//! Guards explicit dependencies between the library's top-level modules. Platform
//! branches are combined. Macro expansions and compiler name resolution are not modeled.
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use syn::punctuated::Punctuated;
use syn::visit::{self, Visit};
use syn::{Attribute, Item, ItemMod, Meta, Token, UseTree};

type Graph = BTreeMap<String, BTreeSet<String>>;

fn parse(path: &Path) -> syn::File {
    let source = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    syn::parse_file(&source).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

// Evaluate the test flag as false; other flags depend on the build target.
fn production_cfg(meta: &Meta) -> Option<bool> {
    if meta.path().is_ident("test") { return Some(false); }
    let Meta::List(list) = meta else { return None };
    let args = list.parse_args_with(Punctuated::<Meta, Token![,]>::parse_terminated).ok()?;
    if list.path.is_ident("not") {
        return production_cfg(args.first()?).map(|v| !v);
    }
    let all = list.path.is_ident("all");
    if !all && !list.path.is_ident("any") { return None; }
    let mut result = Some(all);
    for arg in args {
        match production_cfg(&arg) {
            Some(value) if value != all => return Some(!all),
            None => result = None,
            _ => {}
        }
    }
    result
}

fn test_only(attrs: &[Attribute]) -> bool {
    attrs.iter().any(|a| a.path().is_ident("test") || (a.path().is_ident("cfg")
        && a.parse_args::<Meta>().ok().and_then(|m| production_cfg(&m)) == Some(false)))
}

// Expand grouped imports once, including aliases and root re-exports.
fn imports(tree: &UseTree, path: &mut Vec<String>, emit: &mut impl FnMut(&[String], &str)) {
    match tree {
        UseTree::Path(p) => {
            path.push(p.ident.to_string());
            imports(&p.tree, path, emit);
            path.pop();
        }
        UseTree::Group(g) => {
            for child in &g.items { imports(child, path, emit); }
        }
        leaf => {
            let (name, alias) = match leaf {
                UseTree::Name(n) => (n.ident.to_string(), n.ident.to_string()),
                UseTree::Rename(r) => (r.ident.to_string(), r.rename.to_string()),
                UseTree::Glob(_) => ("*".into(), "*".into()),
                _ => unreachable!(),
            };
            path.push(name);
            emit(path, &alias);
            path.pop();
        }
    }
}

struct Scanner<'a> {
    // An entry for each crate-root module or re-export, mapped to its owner.
    owners: &'a BTreeMap<String, String>,
    targets: &'a mut BTreeSet<String>,
    dir: PathBuf,
    depth: usize,
}

impl Scanner<'_> {
    fn record(&mut self, path: &[String]) {
        let segment = if path.first().is_some_and(|p| p == "crate") { 1 } else {
            let up = path.iter().take_while(|p| p.as_str() == "super").count();
            if up != self.depth { return; }
            up
        };
        if let Some(owner) = path.get(segment).and_then(|p| self.owners.get(p)) {
            self.targets.insert(owner.clone());
        }
    }
}

impl<'ast> Visit<'ast> for Scanner<'_> {
    fn visit_item(&mut self, item: &'ast Item) {
        let attrs = match item {
            Item::Mod(i) => &i.attrs, Item::Use(i) => &i.attrs, Item::Fn(i) => &i.attrs,
            Item::Impl(i) => &i.attrs, Item::Struct(i) => &i.attrs, Item::Enum(i) => &i.attrs,
            Item::Const(i) => &i.attrs, Item::Static(i) => &i.attrs, Item::Type(i) => &i.attrs,
            Item::Trait(i) => &i.attrs, _ => return visit::visit_item(self, item),
        };
        if !test_only(attrs) { visit::visit_item(self, item); }
    }

    fn visit_item_mod(&mut self, item: &'ast ItemMod) {
        let name = item.ident.to_string();
        let child_dir = self.dir.join(&name);
        let mut child = Scanner {
            owners: self.owners, targets: self.targets, dir: child_dir.clone(), depth: self.depth + 1,
        };
        if let Some((_, items)) = &item.content {
            for item in items { child.visit_item(item); }
        } else {
            let flat = child_dir.with_extension("rs");
            let file = if flat.is_file() { flat } else { child_dir.join("mod.rs") };
            child.visit_file(&parse(&file));
        }
    }

    fn visit_item_use(&mut self, item: &'ast syn::ItemUse) {
        imports(&item.tree, &mut Vec::new(), &mut |path, _| self.record(path));
    }

    fn visit_path(&mut self, path: &'ast syn::Path) {
        self.record(&path.segments.iter().map(|s| s.ident.to_string()).collect::<Vec<_>>());
        visit::visit_path(self, path); // Generic arguments can contain module paths too.
    }
}

fn graph(root: &Path) -> Graph {
    let lib = parse(&root.join("lib.rs"));
    let mut owners = BTreeMap::new();
    for item in &lib.items {
        if let Item::Mod(m) = item {
            if !test_only(&m.attrs) { owners.insert(m.ident.to_string(), m.ident.to_string()); }
        }
    }
    let mut result = Graph::from_iter(owners.keys().map(|m| (m.clone(), BTreeSet::new())));
    for item in &lib.items {
        if let Item::Use(u) = item {
            imports(&u.tree, &mut Vec::new(), &mut |path, alias| {
                let Some(module) = path.iter().find(|p| p.as_str() != "crate") else { return };
                if result.contains_key(module) { owners.insert(alias.to_owned(), module.clone()); }
            });
        }
    }
    for item in &lib.items {
        if let Item::Mod(m) = item {
            let name = m.ident.to_string();
            if test_only(&m.attrs) { continue; }
            let targets = result.get_mut(&name).unwrap();
            Scanner { owners: &owners, targets, dir: root.to_owned(), depth: 0 }.visit_item_mod(m);
            targets.remove(&name);
        }
    }
    result
}

#[test]
fn production_modules_are_acyclic() {
    let mut graph = graph(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"));
    if std::env::var_os("ONEOMI_PRINT_ARCH_GRAPH").is_some() {
        println!("{}", serde_json::to_string_pretty(&graph).unwrap());
    }
    // Removing leaves must eventually empty any finite acyclic graph.
    while !graph.is_empty() {
        let leaves: BTreeSet<_> = graph.iter().filter(|(_, deps)| deps.is_empty()).map(|(m, _)| m.clone()).collect();
        assert!(!leaves.is_empty(), "仍在环中或依赖环的模块：{graph:#?}");
        graph.retain(|module, deps| {
            deps.retain(|dep| !leaves.contains(dep));
            !leaves.contains(module)
        });
    }
}

#[test]
fn scan_groups_generics_parent_paths_and_cfg() {
    let file = syn::parse_file(r#"
        use crate::{a as alias, b::{self, X}};
        #[cfg(windows)] fn platform() { let _: Option<crate::c::X>; }
        #[cfg(all(test, unix))] fn test_helper() { crate::only_tests::run() }
        mod child { fn call() { super::super::d::run() } }
    "#).unwrap();
    let owners = ["a", "b", "c", "d", "only_tests"].map(|m| (m.to_owned(), m.to_owned())).into();
    let mut targets = BTreeSet::new();
    Scanner { owners: &owners, targets: &mut targets, dir: PathBuf::new(), depth: 1 }.visit_file(&file);
    assert_eq!(targets, ["a", "b", "c", "d"].map(str::to_owned).into());
}
