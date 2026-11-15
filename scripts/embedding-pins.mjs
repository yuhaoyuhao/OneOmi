// 离线 embedding 运行时的固定值：模型、分词器、ONNX Runtime 与清单字段。
// 构建前置检查、打包后验证与生成脚本共用这一份，避免三处漂移。
export const EMBEDDING_MODEL_ID = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2";
export const EMBEDDING_MODEL_REVISION = "e8f8c211226b894fcb81acc59f3b34ba3efd5f42";
export const EMBEDDING_RUNTIME = "onnxruntime-1.20.1";
export const EMBEDDING_MODEL_SHA256 = "783fea82d71a58179b830a4dbd2d58447e640609e98eedf9ffa12622d375a672";
export const EMBEDDING_TOKENIZER_SHA256 = "2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8";
export const EMBEDDING_RUNTIME_SHA256 = "530cdb5a0de774677d369a83ec8912b0242e9769acd12d34b61412ee6ae368ae";
export const EMBEDDING_DIMENSION = 384;

export const EMBEDDING_REQUIRED_FILES = [
  "oneomi-embedding",
  "embedding-model.onnx",
  "embedding-tokenizer.json",
  "embedding-manifest.json",
  "Frameworks/libonnxruntime.1.20.1.dylib",
  "LICENSE-MODEL.txt",
  "MODEL-PROVENANCE.txt",
  "LICENSE-ONNXRUNTIME.txt",
  "ThirdPartyNotices-ONNXRUNTIME.txt",
];
