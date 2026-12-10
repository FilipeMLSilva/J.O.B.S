use super::*;

/// `name: relations` for every type, in order.
fn types(path: &str, text: &str) -> Vec<String> {
    extract(path, text)
        .types()
        .map(|d| {
            let r = relation_text(d);
            format!(
                "{} {}{}",
                d.kind,
                d.name,
                if r.is_empty() {
                    String::new()
                } else {
                    format!(": {r}")
                }
            )
        })
        .collect()
}

fn funcs(path: &str, text: &str) -> Vec<String> {
    extract(path, text)
        .decls
        .into_iter()
        .filter(|d| is_callable(&d.kind))
        .map(|d| d.name)
        .collect()
}

#[test]
fn kotlin_superclass_interfaces_objects_and_extensions() {
    let src = "package a\n\n@Composable\nclass OfferViewModel(private val repo: Repo) : BaseViewModel(repo), Refreshable, Loggable {\n    companion object : Factory<OfferViewModel> {\n    }\n    override fun refresh() {}\n}\n\nsealed interface Result : Serializable\ndata class Ok(val v: Int) : Result\nenum class Kind { A, B }\nobject Registry : Map<String, Int> by HashMap()\ntypealias Ids = List<Int>\nfun String.slug(): String = lowercase()\nannotation class Marker\n";
    assert_eq!(
        types("app/src/main/kotlin/OfferViewModel.kt", src),
        [
            "class OfferViewModel: extends BaseViewModel; implements Refreshable, Loggable",
            "object (anonymous): implements Factory",
            "interface Result: extends Serializable",
            "class Ok: implements Result",
            "enum Kind",
            "object Registry: implements Map",
            "type Ids",
            "class Marker",
        ]
    );
    assert_eq!(funcs("a.kt", src), ["refresh", "slug"]);
}

#[test]
fn typescript_java_csharp_and_php() {
    assert_eq!(
        types("src/a.ts", "export abstract class Screen<P> extends React.Component<P> implements Focusable, Disposable {\n}\nexport interface Props extends Base, Other<T> {}\ninterface Plain {}\nexport type Id = string;\nexport enum E { A }\nexport const Panel = class extends Base {};\n"),
        ["class Screen: extends React.Component; implements Focusable, Disposable", "interface Props: extends Base, Other", "interface Plain", "type Id", "enum E", "class Panel: extends Base"]
    );
    assert_eq!(funcs("src/a.ts", "export function load() {}\nexport const save = async (x) => x;\nconst helper = (a) => a;\n"), ["load", "save", "helper"]);
    assert_eq!(
        types("src/main/java/a/OfferService.java", "public final class OfferService extends BaseService implements Service, Closeable {\n  @Override\n  public void close() {}\n}\npublic record Point(int x, int y) implements Shape {}\npublic sealed interface Shape permits Point {}\n"),
        ["class OfferService: extends BaseService; implements Service, Closeable", "record Point: implements Shape", "interface Shape"]
    );
    assert_eq!(
        types("Offer.cs", "public partial class OfferController : ControllerBase, IDisposable where T : class\n{\n}\npublic interface IRepo<T> : IQueryable<T> {}\npublic struct Money : IEquatable<Money> {}\npublic record Person(string Name) : Entity;\n"),
        ["class OfferController: extends ControllerBase; implements IDisposable", "interface IRepo: extends IQueryable", "struct Money: implements IEquatable", "record Person: extends Entity"]
    );
    assert_eq!(
        types("src/Offer.php", "<?php\nfinal class Offer extends Model implements JsonSerializable, Countable\n{\n    use HasFactory, SoftDeletes;\n}\ninterface Repo extends Countable {}\ntrait Loggable {}\n"),
        ["class Offer: extends Model; implements JsonSerializable, Countable; mixes in HasFactory, SoftDeletes", "interface Repo: extends Countable", "trait Loggable"]
    );
}

#[test]
fn swift_dart_scala_and_objective_c() {
    assert_eq!(
        types("Sources/Offer.swift", "final class OfferViewController: UIViewController, UITableViewDelegate {\n}\nstruct Money: Equatable, Codable {}\nprotocol Store: AnyObject {}\nextension Money: CustomStringConvertible {}\nactor Cache {}\n"),
        [
            "class OfferViewController: inherits from or conforms to UIViewController, UITableViewDelegate",
            "struct Money: implements Equatable, Codable",
            "protocol Store: extends AnyObject",
            "extension Money: on Money; implements CustomStringConvertible",
            "actor Cache",
        ]
    );
    assert_eq!(
        types("lib/offer.dart", "class OfferPage extends StatefulWidget with RouteAware, Logging implements Disposable {\n}\nmixin Logging on State<OfferPage> {}\nextension Slug on String {}\nabstract interface class Repo {}\n"),
        ["class OfferPage: extends StatefulWidget; mixes in RouteAware, Logging; implements Disposable", "mixin Logging: on State", "extension Slug: on String", "class Repo"]
    );
    assert_eq!(
        types("src/main/scala/A.scala", "case class Offer(id: Int) extends Entity with Serializable with Logging\ntrait Repo extends Store\nobject Offers extends Repo\n"),
        ["class Offer: extends Entity; mixes in Serializable, Logging", "trait Repo: extends Store", "object Offers: extends Repo"]
    );
    assert_eq!(types("Offer.m", "@interface OfferView : UIView <UITableViewDelegate, Loggable>\n@end\n@protocol Store <NSObject>\n@end\n"), ["class OfferView: extends UIView; implements UITableViewDelegate, Loggable", "protocol Store: implements NSObject"]);
}

#[test]
fn python_ruby_rust_and_go() {
    assert_eq!(types("app/offer.py", "class OfferView(LoginRequiredMixin, generic.DetailView, metaclass=Meta):\n    def get(self):\n        pass\nclass Plain:\n    pass\n"), ["class OfferView: extends LoginRequiredMixin, generic.DetailView", "class Plain"]);
    assert_eq!(
        types("app/models/offer.rb", "class Offer < ApplicationRecord\n  include Searchable\n  extend Enumerable\n  def price; end\nend\nmodule Billing\nend\n"),
        ["class Offer: extends ApplicationRecord; mixes in Searchable, Enumerable", "module Billing"]
    );
    assert_eq!(
        types("src/offer.rs", "pub struct Offer {\n}\npub trait Store: Send + Sync {}\nimpl<T> fmt::Display for Offer {\n}\nimpl Offer {\n    pub fn new() -> Self {}\n}\n"),
        ["struct Offer: implements fmt::Display", "trait Store: extends Send, Sync", "impl fmt::Display for Offer: implements fmt::Display; for Offer"]
    );
    assert_eq!(
        funcs(
            "src/offer.rs",
            "impl Offer {\n    pub fn new() -> Self {}\n}\n"
        ),
        ["new"]
    );
    assert_eq!(
        types("offer.go", "type Offer struct {\n\tBase\n\t*sync.Mutex\n\tName string\n}\ntype Store interface {\n\tio.Reader\n\tGet(id int) Offer\n}\n"),
        ["struct Offer: embeds Base, sync.Mutex", "interface Store: extends io.Reader"]
    );
    assert_eq!(
        funcs(
            "offer.go",
            "func (o *Offer) Price() int {}\nfunc New() *Offer {}\n"
        ),
        ["Price", "New"]
    );
}

#[test]
fn elixir_erlang_haskell_clojure_and_ml() {
    assert_eq!(
        types("lib/offer.ex", "defmodule MyApp.Offer do\n  use GenServer\n  @behaviour MyApp.Store\n  def start_link(x), do: x\nend\ndefimpl String.Chars, for: MyApp.Offer do\nend\n"),
        ["module MyApp.Offer: mixes in GenServer; implements MyApp.Store, String.Chars", "impl String.Chars for MyApp.Offer: implements String.Chars; for MyApp.Offer"]
    );
    assert_eq!(
        types(
            "src/offer.erl",
            "-module(offer).\n-behaviour(gen_server).\ninit(Args) ->\n    ok.\n"
        ),
        ["module offer: implements gen_server"]
    );
    assert_eq!(
        types("src/Offer.hs", "module Offer where\ndata Offer = Offer Int\nclass (Eq a, Show a) => Priced a where\ninstance Priced Offer where\nprice :: Offer -> Int\n"),
        ["module Offer", "type Offer: implements Priced", "class Priced: extends Eq, Show", "impl Priced for Offer: implements Priced; for Offer"]
    );
    assert_eq!(
        types("src/offer.clj", "(ns my-app.offer)\n(defprotocol Priced (price [x]))\n(defrecord Offer [id total] Priced (price [x] total))\n(defn- total-of [x] x)\n"),
        ["module my-app.offer", "protocol Priced", "record Offer: implements Priced"]
    );
    assert_eq!(
        funcs("src/offer.clj", "(defn ^:private total-of? [x] x)\n"),
        ["total-of?"]
    );
    assert_eq!(types("Offer.fs", "type OfferView() =\n    inherit Control()\n    interface IDisposable with\n        member this.Dispose() = ()\n"), ["type OfferView: extends Control; implements IDisposable"]);
}

#[test]
fn cpp_solidity_and_the_scripting_languages() {
    assert_eq!(types("src/offer.hpp", "class Offer;\nclass Offer : public Entity, private Noncopyable {\n};\nenum class Kind { A };\nnamespace billing {\n}\n"), ["class Offer: extends Entity, Noncopyable", "enum Kind", "namespace billing"]);
    assert_eq!(types("contracts/Token.sol", "contract Token is ERC20, Ownable {\n    function mint() public {}\n}\ninterface IVault {}\n"), ["contract Token: extends ERC20, Ownable", "interface IVault"]);
    assert_eq!(
        types(
            "lib/Offer.pm",
            "package Offer;\nuse parent -norequire, 'Entity';\nsub price { }\n"
        ),
        ["package Offer: extends Entity"]
    );
    assert_eq!(
        types(
            "Offer.vb",
            "Public Class OfferForm\n    Inherits Form\n    Implements IDisposable\nEnd Class\n"
        ),
        ["class OfferForm: extends Form; implements IDisposable"]
    );
    assert_eq!(
        types(
            "src/offer.jl",
            "abstract type Priced <: Any end\nmutable struct Offer <: Priced\nend\n"
        ),
        [
            "abstract type Priced: extends Any",
            "struct Offer: extends Priced"
        ]
    );
    assert_eq!(
        types("src/offer.nim", "type\n  Offer* = ref object of Entity\n"),
        ["object Offer: extends Entity"]
    );
    assert_eq!(types("R/offer.R", "setClass(\"Offer\", contains = \"Entity\")\nOfferModel <- R6Class(\"OfferModel\", inherit = BaseModel,\n"), ["class Offer: extends Entity", "class OfferModel: extends BaseModel"]);
    assert_eq!(
        types(
            "main.tf",
            "resource \"aws_s3_bucket\" \"logs\" {\n}\nmodule \"vpc\" {\n}\n"
        ),
        ["resource aws_s3_bucket.logs", "module vpc"]
    );
    assert_eq!(
        funcs(
            "lib/offer.lua",
            "local function total(x) end\nfunction M.price(x) end\n"
        ),
        ["total", "M.price"]
    );
    assert_eq!(
        funcs("run.sh", "deploy() {\n}\nfunction clean {\n}\n"),
        ["deploy", "clean"]
    );
}

#[test]
fn comments_strings_and_unknown_files_give_nothing() {
    assert!(types(
        "a.kt",
        "// class Fake : Base()\n/*\nclass AlsoFake : Base()\n*/\n"
    )
    .is_empty());
    assert!(extract("README.md", "class A extends B").decls.is_empty());
    assert_eq!(extract("a.kt", "").language.as_deref(), Some("Kotlin"));
}

#[test]
fn the_prompt_block_and_the_document_section() {
    let s = extract(
        "Offer.kt",
        "class Offer : Base(), Priced\nfun total() = 1\n",
    );
    assert_eq!(
        prompt_block("Offer.kt", &s, 50, 10_000),
        "--- STRUCTURE of Offer.kt (Kotlin, read from the code by J.O.B.S, exact) ---\nL1 class Offer: extends Base; implements Priced\nfunctions: total\n"
    );
    let md = markdown_section(&[("Offer.kt".to_string(), s)]);
    assert!(md.starts_with(STRUCTURE_HEADING));
    assert!(md.contains("| `Offer` | class | 1 | extends Base; implements Priced |"));
    assert!(md.contains("Functions: `total`"));
    let doc = "# Doc\n\n## Technical\n\nx\n\n## Structure (read from the code)\n\nold\n\n## Non-technical\n\ny\n";
    let fresh = replace_section(doc, "## Structure (read from the code)\n\nnew\n");
    assert_eq!(fresh, "# Doc\n\n## Technical\n\nx\n\n## Non-technical\n\ny\n\n## Structure (read from the code)\n\nnew\n");
    assert_eq!(
        replace_section(&fresh, ""),
        "# Doc\n\n## Technical\n\nx\n\n## Non-technical\n\ny\n"
    );
}

#[test]
fn the_prompt_block_keeps_to_its_budget() {
    let text: String = (0..500).map(|i| format!("fun step{i}() = {i}\n")).collect();
    let s = extract("a.kt", &text);
    let b = prompt_block("a.kt", &s, 150, 2_000);
    assert!(b.chars().count() <= 2_000, "{}", b.chars().count());
    assert!(b.contains("functions: step0, step1,") && b.contains("... and 440 more"));
    assert_eq!(
        prompt_block("a.kt", &s, 150, 20),
        "",
        "not even the header fits: no block"
    );
}

/// non-ASCII text (accents, CJK, emoji, a BOM, CRLF) never panics the extractor on a byte-index slice and still finds the declarations.
#[test]
fn non_ascii_sources_keep_their_structure() {
    let ts = "\u{feff}// ação: não é ASCII 🚀\r\nexport class Ação extends Base {\r\n  nome = \"日本語\";\r\n}\r\nexport function olá(): void {}\r\n";
    let kt = "package a\n// 日本語のコメント 🚀\nclass Café(val nom: String = \"é\") : Base() {\n    fun préparer() {}\n}\n";
    let py = "# -*- coding: utf-8 -*-\nclass Überprüfung(Basis):\n    def größe(self):\n        return \"ß🚀\"\n";
    for (path, text) in [("src/a.ts", ts), ("src/a.kt", kt), ("src/a.py", py)] {
        let s = extract(path, text);
        assert!(!s.is_empty(), "{path}: structure found");
        let _ = prompt_block(path, &s, 40, 400);
        let _ = markdown_section(&[(path.to_string(), s)]);
    }
    assert!(types("src/a.kt", kt).iter().any(|t| t.contains("Café")));
    assert!(types("src/a.py", py)
        .iter()
        .any(|t| t.contains("Überprüfung")));
    // A tiny budget never cuts inside a multi-byte character.
    let s = extract("src/a.kt", kt);
    for max in 1..60 {
        let _ = prompt_block("src/a.kt", &s, 5, max);
    }
}

#[test]
fn regression_zig_pub_fn() {
    assert_eq!(
        funcs(
            "a.zig",
            "pub fn add(a: i32) i32 {\n    return a;\n}\nfn sub(a: i32) i32 {\n    return a;\n}\n"
        ),
        ["add", "sub"]
    );
}

#[test]
fn regression_powershell_names_with_hyphen_and_scope() {
    assert_eq!(
        funcs(
            "a.ps1",
            "function Get-Offer {\n}\nfunction global:Run-It {\n}\nfunction Total {\n}\n"
        ),
        ["Get-Offer", "global:Run-It", "Total"]
    );
}

#[test]
fn regression_ocaml_module_and_module_type_names() {
    assert_eq!(
        types(
            "a.ml",
            "module type S = sig end\nmodule M : S = struct end\n"
        ),
        ["module type S", "module M"]
    );
}

#[test]
fn hyphens_stay_out_of_names_in_other_families() {
    assert_eq!(funcs("a.sh", "deploy-it() {\n}\n"), Vec::<String>::new());
    assert_eq!(funcs("a.lua", "function my-name(x) end\n"), ["my"]);
    assert_eq!(funcs("a.ts", "function load-x() {}\n"), ["load"]);
    assert_eq!(types("a.kt", "class Offer-X : Base()\n"), ["class Offer"]);
}
