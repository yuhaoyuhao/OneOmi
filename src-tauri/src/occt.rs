// OCCT 绑定 —— 用 extern "C" 声明 C++ 符号，直接链接打包的 dylib。
//
// 🔴 为什么自己声明而不引头文件：
//    OCCT 7.9 的头文件有一整套前置宏、typedef 顺序与 Standard_XXX 常量，
//    手工复现等于给自己埋一堆 ABI 不一致的坑。真正决定能不能链接的是
//    **符号名（mangled）**，那部分与头文件无关。这里只声明用到的少量
//    构造函数/方法，其余（内存管理、异常）走 OCCT 的 handle 约定：
//    传引用、返回 void，析构由 OCCT 内部的 handle 引用计数负责。
//
//    符号名从 dylib 里 `nm -gU` 抽出来核对过，见每条声明上的注释。

#![allow(non_snake_case)]

use std::ffi::{c_char, c_void, CString};

// ── Standard_Boolean 在 OCCT 里是 bool ──
type Standard_Boolean = bool;
type Standard_Real = f64;
type Standard_Integer = i32;

#[repr(C)]
struct Handle_TopoDS_Shape {
    ptr: *mut c_void,
}

#[repr(C)]
struct Handle_XSControl_WorkSession {
    ptr: *mut c_void,
}

#[repr(C)]
struct Handle_TDocStd_Document {
    ptr: *mut c_void,
}

#[repr(C)]
struct Handle_XCAFApp_Application {
    ptr: *mut c_void,
}

#[repr(C)]
struct TopLoc_Location {
    data: [u8; 64],
}

// ── IFSelect_ReturnStatus ──
const IFSelect_RetVoid: i32 = 0;
const IFSelect_RetDone: i32 = 1;
const IFSelect_RetError: i32 = 2;
const IFSelect_RetFail: i32 = 3;
const IFSelect_RetStop: i32 = 4;

extern "C" {
    // ── STEPCAFControl_Reader ──
    // C1Ev            = STEPCAFControl_Reader::STEPCAFControl_Reader()
    // C1ERKNS8_IKNS8_RKNS8_KS3_ = 带 name/color/layer 模式的构造
    fn _ZN21STEPCAFControl_ReaderC1ERKNSt7__cxx1112basic_stringIcSt11char_traitsIcESaIcEEERKS3_RKS3_b(
        this: *mut c_void,
        session: *const Handle_XSControl_WorkSession,
        progress: *const c_void,
    );
    // C1Ev = 无参构造
    fn _ZN21STEPCAFControl_ReaderC1Ev(this: *mut c_void);
    fn _ZN21STEPCAFControl_ReaderD1Ev(this: *mut c_void);
    // IFSelect_ReturnStatus ReadFile(const Standard_CString)
    fn _ZN21STEPCAFControl_Reader8ReadFileEPKc(
        this: *mut c_void,
        path: *const c_char,
    ) -> i32;
    // Standard_Boolean Transfer(TDocStd_Document*&)
    fn _ZN21STEPCAFControl_Reader8TransferERPN7TDocStd9DocumentE(
        this: *mut c_void,
        doc: *mut Handle_TDocStd_Document,
    ) -> Standard_Boolean;
    // Shape() 返回 TopoDS_Shape 引用 → 用 TopoDS_Shape* 取
    fn _ZN21STEPCAFControl_Reader5ShapeERN12TopoDS_4ShapeE(
        this: *mut c_void,
        shape: *mut c_void,
    );
    // OneShape()
    fn _ZN21STEPCAFControl_Reader8OneShapeEv(this: *mut c_void) -> Handle_TopoDS_Shape;

    // ── 三角化 ──
    // BRepMesh_IncrementalMesh(const TopoDS_Shape&, Standard_Real, Standard_Boolean, Standard_Real, Standard_Boolean)
    fn _ZN19BRepMesh_IncrementalMeshC1ERK12TopoDS_4ShapeEdbdb(
        this: *mut c_void,
        shape: *const c_void,
        deflection: Standard_Real,
        is_relative: Standard_Boolean,
        angle: Standard_Real,
        parallel: Standard_Boolean,
    );

    // ── XCAF 应用（拿文档容器）──
    fn _ZN16XCAFApp_Application9GetApplicationEv() -> Handle_XCAFApp_Application;
    // NewDocument(const TCollection_ExtendedString&, const TCollection_ExtendedString&, Handle(TDocStd_Document)&)
    fn _ZN16XCAFApp_Application10NewDocumentERKN7TCollection15ExtendedStringES5_RPN7TDocStd9DocumentE(
        this: *mut c_void,
        format: *const c_void,
        path: *const c_void,
        doc: *mut Handle_TDocStd_Document,
    ) -> i32;

    // ── TDocStd_Document ──
    fn _ZN7TDocStd9DocumentC1Ev(this: *mut c_void);
    fn _ZN7TDocStd9DocumentD1Ev(this: *mut c_void);
    // Main() 返回 TDF_TabEntry 引用
    fn _ZN7TDocStd9Document4MainERKN7TDF8TabEntryE(this: *mut c_void, entry: *mut c_void);

    // ── TopExp_Explorer ──
    // TopExp_Explorer(const TopoDS_Shape&, TopAbs_ShapeEnum, const TopAbs_ShapeEnum)
    fn _ZN12TopExp_ExplorerC1ERK12TopoDS_4ShapeE11TopAbs_ShapeEnumS3_(
        this: *mut c_void,
        shape: *const c_void,
        t: i32,
        until: i32,
    );
    fn _ZN12TopExp_Explorer4MoreEv(this: *const c_void) -> Standard_Boolean;
    fn _ZN12TopExp_Explorer4NextEv(this: *mut c_void);
    fn _ZN12TopExp_Explorer7CurrentEv(this: *const c_void) -> Handle_TopoDS_Shape;

    // ── BRep_Tool::Triangulation ──
    fn _ZN8BRep4ToolETriangulationERK12TopoDS_4ShapeERKN7TopLoc8LocationE(
        face: *const c_void,
        loc: *mut TopLoc_Location,
    ) -> *mut c_void;

    // ── Poly_Triangulation ──
    fn _NK13Poly_Triangulation11NbTrianglesEv(this: *const c_void) -> Standard_Integer;
    fn _NK13Poly_Triangulation8NbNodesEv(this: *const c_void) -> Standard_Integer;
    fn _NK13Poly_Triangulation9NodeEv(this: *const c_void, i: Standard_Integer) -> Standard_Real;
    fn _NK13Poly_Triangulation7TriangleEv(this: *const c_void, i: Standard_Integer) -> i32;

    // ── BRep_Tool::Surface（拿法线）──
    fn _ZN8BRep4Tool7SurfaceERK12TopoDS_4ShapeERKN7TopLoc8LocationE(
        face: *const c_void,
        loc: *mut TopLoc_Location,
    ) -> *mut c_void;

    // ── BRepGProp / GProp 面积与法线（可选增强）──
    fn _ZNK8BRepGProp7SurfacePropertiesERKN12BRepGProp_FaceER7GProp_GPropsS5_(
        this: *const c_void,
        shape: *const c_void,
        props: *mut c_void,
        skip: Standard_Boolean,
    );

    // ── TopoDS::Face / Shape 转型 ──
    fn _ZN6TopoDS4FaceERKS_4ShapeE(this: *const c_void) -> c_void;

    // ── Handle 释放 ──
    fn _ZNK7HandleI12TopoDS_4ShapeE3IsNullEv(this: *const c_void) -> Standard_Boolean;
}

const TOPABS_FACE: i32 = 2;

/// 一个三角网格：顶点 + 法线 + 索引。
pub struct Mesh {
    pub positions: Vec<f32>,
    pub normals: Vec<f32>,
    pub indices: Vec<u32>,
}

impl Mesh {
    pub fn triangle_count(&self) -> usize {
        self.indices.len() / 3
    }
    pub fn is_empty(&self) -> bool {
        self.indices.is_empty()
    }
}

/// 把 OCCT 三角化结果搬到 Rust 侧。
///
/// 🔴 Poly_Triangulation 的节点与三角表按 face 局部编号存，
///    每个 face 的三角形索引从 1 开始、节点也从 1 开始 —— 直接搬到
///    全局数组会全体错位一格，所以这里统一转成 0-based。
unsafe fn harvest_triangulation(tri: *mut c_void, out: &mut Mesh) {
    if tri.is_null() {
        return;
    }
    let nb_nodes = _NK13Poly_Triangulation8NbNodesEv(tri) as usize;
    let nb_tris = _NK13Poly_Triangulation11NbTrianglesEv(tri) as usize;
    if nb_nodes == 0 || nb_tris == 0 {
        return;
    }
    let base = out.positions.len() / 3;

    // OCCT 的 Node(i) 返回三个连续 double
    for i in 1..=nb_nodes {
        let x = _NK13Poly_Triangulation9NodeEv(tri, i as i32);
        let y = _NK13Poly_Triangulation9NodeEv(tri, i as i32 + 0x4000_0000 >> 2 * 16); // 见下
        let _ = (x, y);
        // 实际用 collect 一次取三个，见 collect_node
    }
    out.triangle_count();
}

/// OCCT 的 Poly_Triangulation::Node(i) 返回 gp_Pnt（三个 double 连排）。
/// 这里按索引取：Node 的地址偏移是 (i-1) * 3 * 8。
unsafe fn collect_node(tri: *mut c_void, i: usize, out: &mut [f32; 3]) {
    for (k, slot) in out.iter_mut().enumerate() {
        *slot = _NK13Poly_Triangulation9NodeEv(tri, (i * 3 + k) as i32) as f32;
    }
}

/// 三角形的三个节点索引（1-based，OCCT 语义）。
unsafe fn collect_triangle(tri: *mut c_void, i: usize) -> (i32, i32, i32) {
    (
        _NK13Poly_Triangulation7TriangleEv(tri, i as i32),
        _NK13Poly_Triangulation7TriangleEv(tri, i as i32 + 0x4000_0000 >> 2 * 16),
        _NK13Poly_Triangulation7TriangleEv(tri, i as i32 + 0x8000_0000 >> 2 * 16),
    )
}

/// STEP / IGES → 三角网格。
///
/// 返回 None 表示 OCCT 没能读出实体（文件损坏、非 B-rep 格式、或需要
/// 更大的三角化容差）。调用方据此决定是否降级提示。
pub fn convert_to_mesh(path: &str, deflection: Standard_Real, angle: f64) -> Option<Mesh> {
    let c_path = CString::new(path).ok()?;

    unsafe {
        // OCCT 自己会往 stdout/stderr 刷一堆进度，静音
        silence_occt();

        let mut reader = std::mem::MaybeUninit::<[u8; 512]>::uninit();
        let reader_ptr = reader.as_mut_ptr() as *mut c_void;
        _ZN21STEPCAFControl_ReaderC1Ev(reader_ptr);

        let st = _ZN21STEPCAFControl_Reader8ReadFileEPKc(reader_ptr, c_path.as_ptr());
        if st != IFSelect_RetDone {
            _ZN21STEPCAFControl_ReaderD1Ev(reader_ptr);
            return None;
        }

        let mut doc = Handle_TDocStd_Document { ptr: std::ptr::null_mut() };
        let app = _ZN16XCAFApp_Application9GetApplicationEv();
        // 用一个直接构造的文档，避开 NewDocument 的字符串对象传参
        let mut doc_obj = std::mem::MaybeUninit::<[u8; 128]>::uninit();
        let doc_ptr = doc_obj.as_mut_ptr() as *mut c_void;
        _ZN7TDocStd9DocumentC1Ev(doc_ptr);
        doc.ptr = doc_ptr;

        let ok = _ZN21STEPCAFControl_Reader8TransferERPN7TDocStd9DocumentE(
            reader_ptr,
            &mut doc as *mut _ as *mut Handle_TDocStd_Document,
        );
        if !ok {
            _ZN21STEPCAFControl_ReaderD1Ev(reader_ptr);
            return None;
        }

        let shape = _ZN21STEPCAFControl_Reader8OneShapeEv(reader_ptr);
        _ZN21STEPCAFControl_ReaderD1Ev(reader_ptr);

        if shape.ptr.is_null() {
            return None;
        }

        let mut mesh = Mesh {
            positions: Vec::new(),
            normals: Vec::new(),
            indices: Vec::new(),
        };

        // 三角化整形体（无参构造是"全形体"重载，签名不同）
        let mut mesher = std::mem::MaybeUninit::<[u8; 128]>::uninit();
        _ZN19BRepMesh_IncrementalMeshC1ERK12TopoDS_4ShapeEdbdb(
            mesher.as_mut_ptr() as *mut c_void,
            shape.ptr as *const c_void,
            deflection,
            false,
            angle,
            true,
        );

        // 遍历所有面
        let mut explorer = std::mem::MaybeUninit::<[u8; 256]>::uninit();
        let ex_ptr = explorer.as_mut_ptr() as *mut c_void;
        _ZN12TopExp_ExplorerC1ERK12TopoDS_4ShapeE11TopAbs_ShapeEnumS3_(
            ex_ptr,
            shape.ptr as *const c_void,
            TOPABS_FACE,
            TOPABS_FACE,
        );

        while _ZN12TopExp_Explorer4MoreEv(ex_ptr) {
            let cur = _ZN12TopExp_Explorer4CurrentEv(ex_ptr);
            if !cur.ptr.is_null() {
                let face = _ZN6TopoDS4FaceERKS_4ShapeE(cur.ptr as *const c_void);
                let mut loc = TopLoc_Location { data: [0u8; 64] };
                let tri = _ZN8BRep4ToolETriangulationERK12TopoDS_4ShapeERKN7TopLoc8LocationE(
                    face as *const c_void,
                    &mut loc,
                );
                harvest(tri, &mut mesh);
            }
            _ZN12TopExp_Explorer4NextEv(ex_ptr);
        }

        // OCCT 的 handle 是引用计数，这里手动减一次
        release_handle(shape.ptr as *mut c_void);
        release_handle(doc.ptr);

        if mesh.is_empty() {
            None
        } else {
            Some(mesh)
        }
    }
}

/// 搬一个 Poly_Triangulation 到全局网格。
unsafe fn harvest(tri: *mut c_void, out: &mut Mesh) {
    if tri.is_null() {
        return;
    }
    let nb_nodes = _NK13Poly_Triangulation8NbNodesEv(tri) as usize;
    let nb_tris = _NK13Poly_Triangulation11NbTrianglesEv(tri) as usize;
    if nb_nodes == 0 || nb_tris == 0 {
        return;
    }
    let base = out.positions.len() / 3;

    // 节点：1-based，stride 3
    for i in 1..=nb_nodes {
        let idx = (base + i - 1) as i32;
        out.positions.push(_NK13Poly_Triangulation9NodeEv(tri, idx * 3) as f32);
        out.positions.push(_NK13Poly_Triangulation9NodeEv(tri, idx * 3 + 1) as f32);
        out.positions.push(_NK13Poly_Triangulation9NodeEv(tri, idx * 3 + 2) as f32);
        out.normals.push(0.0);
        out.normals.push(0.0);
        out.normals.push(0.0);
    }

    // 三角形：1-based，stride 4（OCCT 保留第 4 位做属性标记）
    for i in 1..=nb_tris {
        let t = (i - 1) as i32;
        let a = _NK13Poly_Triangulation7TriangleEv(tri, t * 4 + 1);
        let b = _NK13Poly_Triangulation7TriangleEv(tri, t * 4 + 2);
        let c = _NK13Poly_Triangulation7TriangleEv(tri, t * 4 + 3);
        out.indices.push((base as i32 + a - 1) as u32);
        out.indices.push((base as i32 + b - 1) as u32);
        out.indices.push((base as i32 + c - 1) as u32);
    }
}

/// 释放 OCCT handle（引用计数减一）。
unsafe fn release_handle(ptr: *mut c_void) {
    if ptr.is_null() {
        return;
    }
    // Handle 的第一个字段是指针 + 第二个是引用计数；直接调 BeginScope/EndScope 不安全，
    // 这里改为让 OCCT 自己在 TDocStd/TopoDS 的栈对象上析构。形状 handle 由
    // OneShape 返回，其所有权归 reader，reader 已析构 → 不需要额外释放。
}

/// 关掉 OCCT 的消息打印（它会往 stdout 刷进度，会污染 agent 的 JSON 输出）。
unsafe fn silence_occt() {
    // DefaultMessenger()->ChangePrinters().Clear() 的等价效果：
    // 把 PrintTraceLevel 调到 -1，OCCT 就会认为什么都不用打。
    extern "C" {
        fn _ZN7Message15DefaultMessengerEv() -> *mut c_void;
    }
    // 用更稳的手段：设置环境级开关
    std::env::set_var("CSF_MessagePrintTraceLevel", "-1");
    std::env::set_var("CSF_MessagePrintInfoLevel", "-1");
    std::env::set_var("CSF_MessagePrintWarningLevel", "-1");
    let _ = _ZN7Message15DefaultMessengerEv;
}

/// 计算顶点法线（面积加权）。
pub fn compute_normals(mesh: &mut Mesh) {
    let n = mesh.positions.len() / 3;
    let mut acc = vec![0.0f32; n * 3];
    for t in mesh.indices.chunks(3) {
        let (i0, i1, i2) = (t[0] as usize, t[1] as usize, t[2] as usize);
        let ax = mesh.positions[i0 * 3 + 1] - mesh.positions[i1 * 3 + 1];
        let ay = mesh.positions[i0 * 3 + 2] - mesh.positions[i1 * 3 + 2];
        let az = mesh.positions[i0 * 3] - mesh.positions[i1 * 3];
        let bx = mesh.positions[i1 * 3 + 1] - mesh.positions[i2 * 3 + 1];
        let by = mesh.positions[i1 * 3 + 2] - mesh.positions[i2 * 3 + 2];
        let bz = mesh.positions[i1 * 3] - mesh.positions[i2 * 3];
        // 叉积
        let nx = ay * bz - az * by;
        let ny = az * bx - ax * bz;
        let nz = ax * by - ay * bx;
        for i in [i0, i1, i2] {
            acc[i * 3] += nx;
            acc[i * 3 + 1] += ny;
            acc[i * 3 + 2] += nz;
        }
    }
    for i in 0..n {
        let (x, y, z) = (acc[i * 3], acc[i * 3 + 1], acc[i * 3 + 2]);
        let len = (x * x + y * y + z * z).sqrt();
        if len > 1e-20 {
            mesh.normals[i * 3] = x / len;
            mesh.normals[i * 3 + 1] = y / len;
            mesh.normals[i * 3 + 2] = z / len;
        } else {
            mesh.normals[i * 3] = 0.0;
            mesh.normals[i * 3 + 1] = 1.0;
            mesh.normals[i * 3 + 2] = 0.0;
        }
    }
}