// OCCT 桥接 —— 把 CAD/3D 格式转成 glTF。
//
// 🔴 为什么用 C++ 而不是 Rust FFI：
//    OCCT 是 C++ 库，它的 handle 是引用计数模板、异常类型与 ABI 都和 Rust
//    的 extern "C" 约定不兼容。手写声明能链接，但在异常传播、临时对象
//    析构时机上会踩很难查的坑。这层胶水用 C++ 写，边界收在两个纯 C 函数上。
//
// 对外只暴露两个函数：
//   oneomi_cad_to_gltf(input, output, deflection, angle) -> 0 成功
//   oneomi_cad_probe(input, out_stats)                 -> 0 成功
//
// 输出是标准 glTF 2.0（.gltf + .bin），前端 three.js 直接能加载。

#include <BRepMesh_IncrementalMesh.hxx>
#include <BRep_Tool.hxx>
#include <BRepGProp.hxx>
#include <GProp_GProps.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Face.hxx>
#include <TopoDS_Shape.hxx>
#include <TopExp_Explorer.hxx>
#include <TopLoc_Location.hxx>
#include <Poly_Triangulation.hxx>
#include <Message.hxx>
#include <Message_PrinterOStream.hxx>

#include <STEPControl_Reader.hxx>
#include <XSControl_Reader.hxx>
#include <TopoDS_Compound.hxx>

#include <BRepTools.hxx>
#include <BRep_Builder.hxx>

#include <cstdio>
#include <cstring>
#include <cstdint>
#include <string>
#include <vector>
#include <map>
#include <fstream>
#include <array>
#include <sstream>
#include <cmath>

static constexpr size_t MAX_CAD_FACES = 500000;
static constexpr size_t MAX_CAD_VERTICES = 3000000;
static constexpr size_t MAX_CAD_TRIANGLES = 5000000;
static constexpr size_t MAX_CAD_OUTPUT_BYTES = 300u * 1024u * 1024u;

extern "C" {

// 统计信息：调用方按这个结构读
struct OneOmiCadStats {
  int32_t faces;
  int32_t vertices;
  int32_t triangles;
  double  surface_area;
  double  bbox[6];   // minx miny minz maxx maxy maxz
};

static void silence_occt() {
  // 🔴 OCCT 默认往 stdout 刷进度，会污染 agent 侧的 JSON 输出。
  //    应用层的 stdout 是「一个字节杂音都不许有」的那种契约，必须静音。
  Message::DefaultMessenger()->ChangePrinters().Clear();
}

static std::string ext_of(const std::string& p) {
  size_t d = p.find_last_of('.');
  if (d == std::string::npos) return "";
  std::string e = p.substr(d + 1);
  for (auto& c : e) c = (char)tolower((unsigned char)c);
  return e;
}

// macOS 文件名可含引号、反斜杠与控制字符，不转义会拼出非法 glTF JSON。
static std::string json_escape(const std::string& s) {
  std::string out;
  for (unsigned char c : s) {
    if (c == '"') out += "\\\"";
    else if (c == '\\') out += "\\\\";
    else if (c < 0x20) {
      char buf[7];
      std::snprintf(buf, sizeof(buf), "\\u%04x", c);
      out += buf;
    } else {
      out += (char)c;
    }
  }
  return out;
}

/// 读 CAD 文件 → TopoDS_Shape。失败返回空。
static TopoDS_Shape read_cad(const char* path) {
  std::string ext = ext_of(path);

  if (ext == "step" || ext == "stp") {
    STEPControl_Reader reader;
    IFSelect_ReturnStatus st = reader.ReadFile(path);
    if (st != IFSelect_RetDone) return TopoDS_Shape();
    if (!reader.TransferRoots()) return TopoDS_Shape();
    return reader.OneShape();
  }

  // 🔴 IGES 刻意不支持：随包分发的 OCCT 里没有 IGESControl 库
  //    （libTKIGES*）。与其留一个必然链接失败的分支，不如在
  //    oneomi_cad_supported 里直接判否，让前端给出可走的替代路径。

  // BREP：OCCT 的原生格式，某些用户会拿它当 CAD 文件
  if (ext == "brep" || ext == "brp") {
    TopoDS_Shape shape;
    BRep_Builder builder;
    if (!BRepTools::Read(shape, path, builder)) return TopoDS_Shape();
    return shape;
  }

  return TopoDS_Shape();
}

struct Buf {
  std::vector<uint8_t> b;
  void f32(float v) {
    uint8_t tmp[4];
    std::memcpy(tmp, &v, 4);
    b.insert(b.end(), tmp, tmp + 4);
  }
  void u32(uint32_t v) {
    uint8_t tmp[4];
    std::memcpy(tmp, &v, 4);
    b.insert(b.end(), tmp, tmp + 4);
  }
};

/// 转成 glTF 2.0（.gltf + 独立 .bin）。
///
/// 🔴 输出拆两个文件而不是 data URI：三角网格常常几 MB，
///    base64 塞进 JSON 会让 WebView 的 IPC 卡住。
static int cad_to_gltf(const char* in_path,
                       const char* out_gltf,
                       double deflection,
                       double angle) {
  silence_occt();

  TopoDS_Shape shape = read_cad(in_path);
  if (shape.IsNull()) return 2;

  // 三角化。deflection 越小越精细也越慢 —— 0.5 是「看得清又不卡」的档位。
  try {
    BRepMesh_IncrementalMesh mesher(shape, deflection, Standard_False,
                                    angle, Standard_True);
    mesher.Perform();
  } catch (const Standard_Failure&) {
    return 3;
  } catch (...) {
    return 3;
  }

  std::vector<float> positions, normals;
  std::vector<uint32_t> indices;
  std::vector<std::array<double, 4>> face_colors;  // 占位：先出几何

  double bmin[3] = {1e300, 1e300, 1e300};
  double bmax[3] = {-1e300, -1e300, -1e300};
  double area = 0.0;
  int32_t faces = 0;

  for (TopExp_Explorer exp(shape, TopAbs_FACE); exp.More(); exp.Next()) {
    TopoDS_Face face = TopoDS::Face(exp.Current());
    TopLoc_Location loc;
    Handle(Poly_Triangulation) tri = BRep_Tool::Triangulation(face, loc);
    if (tri.IsNull()) continue;

    // 面属性 → 面积，顺带做面积加权法线
    GProp_GProps props;
    BRepGProp::SurfaceProperties(face, props);
    area += props.Mass();

    faces++;
    if ((size_t)faces > MAX_CAD_FACES) return 7;
    uint32_t base = (uint32_t)(positions.size() / 3);
    int nb = tri->NbNodes();
    int nt = tri->NbTriangles();
    if (positions.size() / 3 + (size_t)nb > MAX_CAD_VERTICES) return 7;
    if (indices.size() / 3 + (size_t)nt > MAX_CAD_TRIANGLES) return 7;

    // 节点的局部坐标要过 loc 变换才是全局坐标
    gp_Trsf trsf = loc.Transformation();
    for (int i = 1; i <= nb; ++i) {
      gp_Pnt p = tri->Node(i);
      p.Transform(trsf);
      positions.push_back((float)p.X());
      positions.push_back((float)p.Y());
      positions.push_back((float)p.Z());
      normals.insert(normals.end(), {0.f, 0.f, 0.f});  // 稍后按面积加权算，每个节点 3 个分量
      for (int k = 0; k < 3; ++k) {
        double v = (k == 0 ? p.X() : k == 1 ? p.Y() : p.Z());
        if (v < bmin[k]) bmin[k] = v;
        if (v > bmax[k]) bmax[k] = v;
      }
    }

    for (int i = 1; i <= tri->NbTriangles(); ++i) {
      const Poly_Triangle& t = tri->Triangle(i);
      // 🔴 OCCT 的三角形节点是 **1-based**；减 1 才能对上我们刚填的数组。
      indices.push_back(base + (uint32_t)t.Value(1) - 1u);
      indices.push_back(base + (uint32_t)t.Value(2) - 1u);
      indices.push_back(base + (uint32_t)t.Value(3) - 1u);
    }
  }

  if (indices.empty()) return 4;
  if ((positions.size() + normals.size() + indices.size()) * sizeof(float) > MAX_CAD_OUTPUT_BYTES) {
    return 7;
  }

  // 面积加权法线
  for (size_t t = 0; t + 2 < indices.size(); t += 3) {
    uint32_t i0 = indices[t], i1 = indices[t + 1], i2 = indices[t + 2];
    float ax = positions[i0 * 3]     - positions[i1 * 3];
    float ay = positions[i0 * 3 + 1] - positions[i1 * 3 + 1];
    float az = positions[i0 * 3 + 2] - positions[i1 * 3 + 2];
    float bx = positions[i1 * 3]     - positions[i2 * 3];
    float by = positions[i1 * 3 + 1] - positions[i2 * 3 + 1];
    float bz = positions[i1 * 3 + 2] - positions[i2 * 3 + 2];
    float nx = ay * bz - az * by;
    float ny = az * bx - ax * bz;
    float nz = ax * by - ay * bx;
    for (uint32_t idx : {i0, i1, i2}) {
      normals[idx * 3]     += nx;
      normals[idx * 3 + 1] += ny;
      normals[idx * 3 + 2] += nz;
    }
  }
  for (size_t i = 0; i + 2 < normals.size(); i += 3) {
    float x = normals[i], y = normals[i + 1], z = normals[i + 2];
    float len = std::sqrt(x * x + y * y + z * z);
    if (len > 1e-20f) { normals[i] /= len; normals[i + 1] /= len; normals[i + 2] /= len; }
    else { normals[i] = 0; normals[i + 1] = 1; normals[i + 2] = 0; }
  }

  // ── 写 .bin ──
  std::string bin_path = std::string(out_gltf);
  size_t dot = bin_path.find_last_of('.');
  if (dot != std::string::npos) bin_path = bin_path.substr(0, dot);
  bin_path += ".bin";

  Buf bin;
  uint32_t posOff = 0;
  bin.b.insert(bin.b.end(), (uint8_t*)positions.data(), (uint8_t*)positions.data() + positions.size() * 4);
  uint32_t nrmOff = (uint32_t)bin.b.size();
  bin.b.insert(bin.b.end(), (uint8_t*)normals.data(), (uint8_t*)normals.data() + normals.size() * 4);
  uint32_t idxOff = (uint32_t)bin.b.size();
  bin.b.insert(bin.b.end(), (uint8_t*)indices.data(), (uint8_t*)indices.data() + indices.size() * 4);
  uint32_t totalLen = (uint32_t)bin.b.size();
  while (bin.b.size() % 4) bin.b.push_back(0);

  std::ofstream bf(bin_path, std::ios::binary);
  bf.write((const char*)bin.b.data(), (std::streamsize)bin.b.size());
  bf.close();
  if (!bf) {
    std::remove(bin_path.c_str());
    return 5;
  }

  std::string binName = bin_path.substr(bin_path.find_last_of('/') + 1);

  // ── 写 .gltf ──
  std::ostringstream j;
  j << "{\n";
  j << "\"asset\":{\"version\":\"2.0\",\"generator\":\"OneOmi CAD bridge\"},\n";
  j << "\"scene\":0,\n\"scenes\":[{\"nodes\":[0]}],\n";
  j << "\"nodes\":[{\"mesh\":0,\"name\":\"CAD\"}],\n";
  j << "\"meshes\":[{\"primitives\":[{\"attributes\":{\"POSITION\":0,\"NORMAL\":1},\"indices\":2,\"material\":0}]}],\n";
  j << "\"materials\":[{\"pbrMetallicRoughness\":{\"baseColorFactor\":[0.76,0.79,0.84,1.0],"
       "\"metallicFactor\":0.15,\"roughnessFactor\":0.6},\"doubleSided\":true}],\n";
  j << "\"buffers\":[{\"uri\":\"" << json_escape(binName) << "\",\"byteLength\":" << totalLen << "}],\n";
  j << "\"bufferViews\":["
       "{\"buffer\":0,\"byteOffset\":" << posOff << ",\"byteLength\":" << positions.size() * 4 << ",\"target\":34962},"
       "{\"buffer\":0,\"byteOffset\":" << nrmOff << ",\"byteLength\":" << normals.size() * 4 << ",\"target\":34962},"
       "{\"buffer\":0,\"byteOffset\":" << idxOff << ",\"byteLength\":" << indices.size() * 4 << ",\"target\":34963}"
       "],\n";
  j << "\"accessors\":["
       "{\"bufferView\":0,\"componentType\":5126,\"count\":" << positions.size() / 3 << ",\"type\":\"VEC3\"},"
       "{\"bufferView\":1,\"componentType\":5126,\"count\":" << normals.size() / 3 << ",\"type\":\"VEC3\"},"
       "{\"bufferView\":2,\"componentType\":5125,\"count\":" << indices.size() << ",\"type\":\"SCALAR\"}"
       "]\n}\n";

  std::ofstream gf(out_gltf);
  gf << j.str();
  gf.close();
  if (!gf) {
    std::remove(out_gltf);
    return 5;
  }

  return 0;
}

/// 只读几何信息，不落盘 —— 给 App 显示"这个文件里有什么"。
static int cad_probe(const char* in_path, OneOmiCadStats* out, double deflection) {
  silence_occt();
  if (!out) return 1;

  TopoDS_Shape shape = read_cad(in_path);
  if (shape.IsNull()) return 2;

  try {
    BRepMesh_IncrementalMesh mesher(shape, deflection, Standard_False, 0.5, Standard_True);
    mesher.Perform();
  } catch (...) {
    return 3;
  }

  int32_t faces = 0, tris = 0, verts = 0;
  double area = 0.0;
  double bmin[3] = {1e300, 1e300, 1e300};
  double bmax[3] = {-1e300, -1e300, -1e300};

  for (TopExp_Explorer exp(shape, TopAbs_FACE); exp.More(); exp.Next()) {
    TopoDS_Face face = TopoDS::Face(exp.Current());
    TopLoc_Location loc;
    Handle(Poly_Triangulation) tri = BRep_Tool::Triangulation(face, loc);
    GProp_GProps props;
    BRepGProp::SurfaceProperties(face, props);
    area += props.Mass();
    faces++;
    if (tri.IsNull()) continue;
    tris += tri->NbTriangles();
    verts += tri->NbNodes();
    gp_Trsf trsf = loc.Transformation();
    for (int i = 1; i <= tri->NbNodes(); ++i) {
      gp_Pnt p = tri->Node(i);
      p.Transform(trsf);
      double c[3] = {p.X(), p.Y(), p.Z()};
      for (int k = 0; k < 3; ++k) {
        if (c[k] < bmin[k]) bmin[k] = c[k];
        if (c[k] > bmax[k]) bmax[k] = c[k];
      }
    }
  }

  out->faces = faces;
  out->vertices = verts;
  out->triangles = tris;
  out->surface_area = area;
  for (int k = 0; k < 3; ++k) {
    out->bbox[k] = bmin[k];
    out->bbox[k + 3] = bmax[k];
  }
  return 0;
}

// 🔴 C++ 异常穿过 extern "C" 边界进入 Rust 是未定义行为。OCCT 在读文件
//    （STEPControl_Reader / BRepTools::Read）、求面属性等处都可能抛异常，
//    所以入口整体兜住，统一返回 6。
int oneomi_cad_to_gltf(const char* in_path,
                       const char* out_gltf,
                       double deflection,
                       double angle) {
  try {
    return cad_to_gltf(in_path, out_gltf, deflection, angle);
  } catch (...) {
    return 6;
  }
}

int oneomi_cad_probe(const char* in_path, OneOmiCadStats* out, double deflection) {
  try {
    return cad_probe(in_path, out, deflection);
  } catch (...) {
    return 6;
  }
}

/// 这个文件能不能被这条管线处理。给 Rust 侧做前置判断，省掉无谓的 spawn。
int oneomi_cad_supported(const char* in_path) {
  silence_occt();
  std::string ext = ext_of(in_path);
  return (ext == "step" || ext == "stp" || ext == "brep" || ext == "brp") ? 1 : 0;
}

}  // extern "C"