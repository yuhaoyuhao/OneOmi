#ifndef ONEOMI_EMBEDDING_ORT_H
#define ONEOMI_EMBEDDING_ORT_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct OneOmiOrtSession OneOmiOrtSession;

/*
 * This is intentionally a very small C ABI.  Swift owns tokenisation and
 * the input buffers; this bridge owns only the ONNX Runtime session and
 * returns mean-pooled, L2-normalised sentence vectors.
 */
int oneomi_ort_create(const char *model_path,
                      OneOmiOrtSession **out_session,
                      char *error_buffer,
                      size_t error_buffer_size);

int oneomi_ort_embed(const OneOmiOrtSession *session,
                     const int64_t *input_ids,
                     const int64_t *attention_mask,
                     const int64_t *token_type_ids,
                     size_t batch_size,
                     size_t sequence_length,
                     float *output_vectors,
                     size_t output_dimension,
                     char *error_buffer,
                     size_t error_buffer_size);

void oneomi_ort_destroy(OneOmiOrtSession *session);

#ifdef __cplusplus
}
#endif

#endif
