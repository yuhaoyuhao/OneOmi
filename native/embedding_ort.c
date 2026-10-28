#include "embedding_ort.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <onnxruntime_c_api.h>

struct OneOmiOrtSession {
  const OrtApi *api;
  OrtEnv *env;
  OrtSessionOptions *options;
  OrtSession *session;
  OrtMemoryInfo *memory_info;
  char *input_names[3];
  char *output_name;
  size_t output_dimension;
};

static void clear_error(char *buffer, size_t size) {
  if (buffer != NULL && size > 0) buffer[0] = '\0';
}

static void set_error(char *buffer, size_t size, const char *message) {
  if (buffer == NULL || size == 0) return;
  if (message == NULL) message = "unknown ONNX Runtime error";
  snprintf(buffer, size, "%s", message);
}

static int check_status(const OrtApi *api,
                        OrtStatus *status,
                        char *error_buffer,
                        size_t error_buffer_size) {
  if (status == NULL) return 0;
  const char *message = api->GetErrorMessage(status);
  set_error(error_buffer, error_buffer_size, message);
  api->ReleaseStatus(status);
  return -1;
}

static int check_status_with_context(const OrtApi *api,
                                     OrtStatus *status,
                                     const char *context,
                                     char *error_buffer,
                                     size_t error_buffer_size) {
  if (status == NULL) return 0;
  const char *message = api->GetErrorMessage(status);
  if (error_buffer != NULL && error_buffer_size > 0) {
    snprintf(error_buffer, error_buffer_size, "%s: %s", context, message);
  }
  api->ReleaseStatus(status);
  return -1;
}

static int allocator_copy_name(const OrtApi *api,
                               const OrtSession *session,
                               size_t index,
                               int output,
                               char **name,
                               char *error_buffer,
                               size_t error_buffer_size) {
  OrtAllocator *allocator = NULL;
  OrtStatus *status = api->GetAllocatorWithDefaultOptions(&allocator);
  if (check_status(api, status, error_buffer, error_buffer_size) != 0) return -1;

  char *owned_name = NULL;
  status = output
      ? api->SessionGetOutputName(session, index, allocator, &owned_name)
      : api->SessionGetInputName(session, index, allocator, &owned_name);
  if (check_status(api, status, error_buffer, error_buffer_size) != 0) return -1;

  size_t length = strlen(owned_name);
  char *copy = (char *)malloc(length + 1);
  if (copy == NULL) {
    allocator->Free(allocator, owned_name);
    set_error(error_buffer, error_buffer_size, "out of memory copying ONNX tensor name");
    return -1;
  }
  memcpy(copy, owned_name, length + 1);
  allocator->Free(allocator, owned_name);
  *name = copy;
  return 0;
}

static int find_named_input(struct OneOmiOrtSession *session,
                             const char *name,
                             size_t *index,
                             char *error_buffer,
                             size_t error_buffer_size) {
  const OrtApi *api = session->api;
  size_t count = 0;
  OrtStatus *status = api->SessionGetInputCount(session->session, &count);
  if (check_status(api, status, error_buffer, error_buffer_size) != 0) return -1;

  for (size_t i = 0; i < count; ++i) {
    char *candidate = NULL;
    if (allocator_copy_name(api, session->session, i, 0, &candidate,
                            error_buffer, error_buffer_size) != 0) return -1;
    int equal = strcmp(candidate, name) == 0;
    free(candidate);
    if (equal) {
      *index = i;
      return 0;
    }
  }

  if (error_buffer != NULL && error_buffer_size > 0) {
    snprintf(error_buffer, error_buffer_size, "ONNX model is missing input '%s'", name);
  }
  return -1;
}

static int find_named_output(struct OneOmiOrtSession *session,
                             const char *name,
                             size_t *index,
                             char *error_buffer,
                             size_t error_buffer_size) {
  const OrtApi *api = session->api;
  size_t count = 0;
  OrtStatus *status = api->SessionGetOutputCount(session->session, &count);
  if (check_status(api, status, error_buffer, error_buffer_size) != 0) return -1;

  for (size_t i = 0; i < count; ++i) {
    char *candidate = NULL;
    if (allocator_copy_name(api, session->session, i, 1, &candidate,
                            error_buffer, error_buffer_size) != 0) return -1;
    int equal = strcmp(candidate, name) == 0;
    free(candidate);
    if (equal) {
      *index = i;
      return 0;
    }
  }

  if (error_buffer != NULL && error_buffer_size > 0) {
    snprintf(error_buffer, error_buffer_size, "ONNX model is missing output '%s'", name);
  }
  return -1;
}

int oneomi_ort_create(const char *model_path,
                      OneOmiOrtSession **out_session,
                      char *error_buffer,
                      size_t error_buffer_size) {
  clear_error(error_buffer, error_buffer_size);
  if (model_path == NULL || out_session == NULL) {
    set_error(error_buffer, error_buffer_size, "model path and output session are required");
    return -1;
  }
  *out_session = NULL;

  const OrtApi *api = OrtGetApiBase()->GetApi(ORT_API_VERSION);
  if (api == NULL) {
    set_error(error_buffer, error_buffer_size, "ONNX Runtime C API version is unavailable");
    return -1;
  }

  struct OneOmiOrtSession *session =
      (struct OneOmiOrtSession *)calloc(1, sizeof(struct OneOmiOrtSession));
  if (session == NULL) {
    set_error(error_buffer, error_buffer_size, "out of memory creating ONNX session");
    return -1;
  }
  session->api = api;

  OrtStatus *status = api->CreateEnv(ORT_LOGGING_LEVEL_WARNING, "oneomi-embedding", &session->env);
  if (check_status_with_context(api, status, "CreateEnv", error_buffer, error_buffer_size) != 0) {
    oneomi_ort_destroy(session);
    return -1;
  }
  status = api->DisableTelemetryEvents(session->env);
  if (check_status_with_context(api, status, "DisableTelemetryEvents", error_buffer, error_buffer_size) != 0) {
    oneomi_ort_destroy(session);
    return -1;
  }
  status = api->CreateSessionOptions(&session->options);
  if (check_status_with_context(api, status, "CreateSessionOptions", error_buffer, error_buffer_size) != 0) {
    oneomi_ort_destroy(session);
    return -1;
  }
  // Let ONNX Runtime choose the available CPU parallelism.  A single thread
  // makes an eight-text batch roughly an order of magnitude slower on Apple
  // Silicon; the caller already bounds batch size to keep memory bounded.
  status = api->SetIntraOpNumThreads(session->options, 0);
  if (check_status_with_context(api, status, "SetIntraOpNumThreads", error_buffer, error_buffer_size) != 0) {
    oneomi_ort_destroy(session);
    return -1;
  }
  status = api->SetSessionGraphOptimizationLevel(session->options, ORT_ENABLE_ALL);
  if (check_status_with_context(api, status, "SetGraphOptimizationLevel", error_buffer, error_buffer_size) != 0) {
    oneomi_ort_destroy(session);
    return -1;
  }
  status = api->CreateSession(session->env, model_path, session->options, &session->session);
  if (check_status_with_context(api, status, "CreateSession", error_buffer, error_buffer_size) != 0) {
    oneomi_ort_destroy(session);
    return -1;
  }
  status = api->CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &session->memory_info);
  if (check_status_with_context(api, status, "CreateCpuMemoryInfo", error_buffer, error_buffer_size) != 0) {
    oneomi_ort_destroy(session);
    return -1;
  }

  const char *required_inputs[] = {"input_ids", "attention_mask", "token_type_ids"};
  for (size_t i = 0; i < 3; ++i) {
    size_t index = 0;
    if (find_named_input(session, required_inputs[i], &index,
                         error_buffer, error_buffer_size) != 0) {
      oneomi_ort_destroy(session);
      return -1;
    }
    if (allocator_copy_name(api, session->session, index, 0, &session->input_names[i],
                            error_buffer, error_buffer_size) != 0) {
      oneomi_ort_destroy(session);
      return -1;
    }
  }
  size_t output_index = 0;
  if (find_named_output(session, "last_hidden_state", &output_index,
                        error_buffer, error_buffer_size) != 0) {
    oneomi_ort_destroy(session);
    return -1;
  }
  if (allocator_copy_name(api, session->session, output_index, 1, &session->output_name,
                          error_buffer, error_buffer_size) != 0) {
    oneomi_ort_destroy(session);
    return -1;
  }

  // The selected MiniLM model has a fixed 384-dimensional float output.  We
  // still verify the reported shape during each run below.
  session->output_dimension = 384;
  *out_session = session;
  return 0;
}

int oneomi_ort_embed(const OneOmiOrtSession *session,
                     const int64_t *input_ids,
                     const int64_t *attention_mask,
                     const int64_t *token_type_ids,
                     size_t batch_size,
                     size_t sequence_length,
                     float *output_vectors,
                     size_t output_dimension,
                     char *error_buffer,
                     size_t error_buffer_size) {
  clear_error(error_buffer, error_buffer_size);
  if (session == NULL || input_ids == NULL || attention_mask == NULL ||
      token_type_ids == NULL || output_vectors == NULL || batch_size == 0 ||
      sequence_length == 0 || output_dimension == 0) {
    set_error(error_buffer, error_buffer_size, "invalid ONNX embedding input");
    return -1;
  }
  if (output_dimension != session->output_dimension) {
    set_error(error_buffer, error_buffer_size, "unexpected embedding dimension");
    return -1;
  }

  const OrtApi *api = session->api;
  const int64_t shape[2] = {(int64_t)batch_size, (int64_t)sequence_length};
  const size_t element_count = batch_size * sequence_length;
  const int64_t *input_data[] = {input_ids, attention_mask, token_type_ids};
  OrtValue *inputs[3] = {NULL, NULL, NULL};
  OrtValue *outputs[1] = {NULL};
  const char *input_names[3] = {
      session->input_names[0], session->input_names[1], session->input_names[2]};
  const char *output_names[1] = {session->output_name};
  int result = -1;

  for (size_t i = 0; i < 3; ++i) {
    OrtStatus *status = api->CreateTensorWithDataAsOrtValue(
        session->memory_info,
        (void *)input_data[i],
        element_count * sizeof(int64_t),
        shape,
        2,
        ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64,
        &inputs[i]);
    if (check_status_with_context(api, status, "CreateTensorWithDataAsOrtValue",
                                  error_buffer, error_buffer_size) != 0) {
      goto cleanup;
    }
  }

  {
    OrtStatus *status = api->Run(session->session, NULL, input_names,
                                 (const OrtValue *const *)inputs, 3,
                                 output_names, 1, outputs);
    if (check_status_with_context(api, status, "Run", error_buffer, error_buffer_size) != 0) {
      goto cleanup;
    }
  }

  {
    OrtTensorTypeAndShapeInfo *shape_info = NULL;
    OrtStatus *status = api->GetTensorTypeAndShape(outputs[0], &shape_info);
    if (check_status_with_context(api, status, "GetTensorTypeAndShape",
                                  error_buffer, error_buffer_size) != 0) goto cleanup;

    size_t rank = 0;
    status = api->GetDimensionsCount(shape_info, &rank);
    if (check_status_with_context(api, status, "GetDimensionsCount",
                                  error_buffer, error_buffer_size) != 0) {
      api->ReleaseTensorTypeAndShapeInfo(shape_info);
      goto cleanup;
    }
    if (rank != 3) {
      api->ReleaseTensorTypeAndShapeInfo(shape_info);
      set_error(error_buffer, error_buffer_size, "embedding output is not rank three");
      goto cleanup;
    }
    int64_t dimensions[3] = {0, 0, 0};
    status = api->GetDimensions(shape_info, dimensions, 3);
    if (check_status_with_context(api, status, "GetDimensions",
                                  error_buffer, error_buffer_size) != 0) {
      api->ReleaseTensorTypeAndShapeInfo(shape_info);
      goto cleanup;
    }
    if (dimensions[0] != (int64_t)batch_size ||
        dimensions[1] != (int64_t)sequence_length ||
        dimensions[2] != (int64_t)output_dimension) {
      api->ReleaseTensorTypeAndShapeInfo(shape_info);
      set_error(error_buffer, error_buffer_size, "unexpected embedding output shape");
      goto cleanup;
    }
    api->ReleaseTensorTypeAndShapeInfo(shape_info);

    void *raw_output = NULL;
    status = api->GetTensorMutableData(outputs[0], &raw_output);
    if (check_status_with_context(api, status, "GetTensorMutableData",
                                  error_buffer, error_buffer_size) != 0) goto cleanup;
    const float *hidden = (const float *)raw_output;
    for (size_t batch = 0; batch < batch_size; ++batch) {
      float *vector = output_vectors + batch * output_dimension;
      double count = 0.0;
      for (size_t token = 0; token < sequence_length; ++token) {
        if (attention_mask[batch * sequence_length + token] == 0) continue;
        count += 1.0;
        const float *row = hidden + (batch * sequence_length + token) * output_dimension;
        for (size_t dim = 0; dim < output_dimension; ++dim) vector[dim] += row[dim];
      }
      if (count <= 0.0) count = 1.0;
      double norm = 0.0;
      for (size_t dim = 0; dim < output_dimension; ++dim) {
        vector[dim] = (float)((double)vector[dim] / count);
        norm += (double)vector[dim] * (double)vector[dim];
      }
      norm = sqrt(norm);
      if (norm > 0.0) {
        for (size_t dim = 0; dim < output_dimension; ++dim) {
          vector[dim] = (float)((double)vector[dim] / norm);
        }
      }
    }
    result = 0;
  }

cleanup:
  if (outputs[0] != NULL) api->ReleaseValue(outputs[0]);
  for (size_t i = 0; i < 3; ++i) {
    if (inputs[i] != NULL) api->ReleaseValue(inputs[i]);
  }
  return result;
}

void oneomi_ort_destroy(OneOmiOrtSession *session) {
  if (session == NULL) return;
  const OrtApi *api = session->api;
  if (api != NULL) {
    if (session->output_name != NULL) free(session->output_name);
    for (size_t i = 0; i < 3; ++i) {
      if (session->input_names[i] != NULL) free(session->input_names[i]);
    }
    if (session->memory_info != NULL) api->ReleaseMemoryInfo(session->memory_info);
    if (session->session != NULL) api->ReleaseSession(session->session);
    if (session->options != NULL) api->ReleaseSessionOptions(session->options);
    if (session->env != NULL) api->ReleaseEnv(session->env);
  }
  free(session);
}
