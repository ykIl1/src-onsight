"""End-to-end checks using the same native server as tests/regression.py."""
from pathlib import Path


def check_bindings(root, send, spot):
    cpp = root / "probe.cpp"
    cpp.write_text((Path(__file__).with_name("probe.cpp")).read_text(encoding="utf8").rstrip() + """

void routed(int);
void routed(double);
void routed(int x) {}
void routed(double y) {}
void route() { routed(1); routed(1.5); }
void ambiguous(int x) {}
void ambiguous(double x) {}
void uncertain() { ambiguous(unknown()); }
namespace first_ns { namespace sub { int value; void ping() {} } }
namespace second_ns { namespace sub { int value; void ping() {} } }
int check() { int value = 0; first_ns::sub::ping(); second_ns::sub::ping(); return first_ns::sub::value + second_ns::sub::value + value; }
void qualified(const int);
void qualified(int v) {}
namespace own { void alone() {} }
void partial() { unknown_scope::alone(); }
void mixed(int);
void mixed(double) {}
void call_mixed(int x) { mixed(1); mixed(x+1); }
void defaults(int, int = 1);
void defaults(int a, int b) {}
void defaults(double a, int b) {}
void test_defaults() { defaults(1.5); }
struct Baz { void foo(); };
void Baz::foo() {}
void run_baz() { Baz c; c.foo(); }
namespace Reopened { void hello() {} }
namespace Reopened { void world() {} }
void ns_test() { Reopened::hello(); Reopened::world(); }
struct Built { Built(); };
Built::Built() {}
struct SimpleName { int number; };
SimpleName instance;
int member_count;
struct Left { int member_count; int read(){ return member_count; } };
struct Right { int member_count; int read(){ return member_count; } };
void use(Left* a,Right* b){ a->member_count++; b->member_count++; }
struct Service { static int val; };
int Service::val=1;
int read_service(){ return Service::val; }
void compete(double) {}
namespace detail { void compete(int) {} }
void run_compete(){ compete(1); }
namespace one { namespace sub { void match(long){} void run(){ match(1); } } }
namespace two { namespace sub { void match(int){} } }
int device_count;
namespace A { struct Device { int device_count; int read() {return device_count;} }; }
namespace B { struct Device { int read() {return device_count;} }; }
""", encoding="utf8")

    c = root / "tokens.c"
    text = """int counter;
int twice(void) { return counter + counter; }
struct First { int state; };
struct Second { int state; };
int both(struct First a, struct Second b) { return a.state + b.state; }
int read_counter(void) { /* counter 😀 */ return counter; }
int once(void) { return 1; }
int two_calls(void) { return once() + once(); }
int
/* named */ named(void) { return 4; }
int deep(void) { int hidden = 0; return """ + " " * 300 + """counter + hidden; }
int chosen(void) { return 1; }
struct device { int (*cb)(void); };
static const struct device table = { .cb = chosen };
int use_cb(void) { int (*fn)(void) = chosen; return fn() + table.cb(); }
"""
    c.write_text(text, encoding="utf8")
    (root / "chip.h").write_text('#if SOC == 1\n#include "on.h"\n#elif SOC == 2\n#include "off.h"\n#endif\n')
    (root / "on.h").write_text("int board_000_ok;\n")
    (root / "off.h").write_text("".join(f"int dormant{i:04d};\n" for i in range(430)))
    (root / "active.c").write_text('#define SOC 1\n#include "chip.h"\nint dormant_active_identifier;\n')
    send("si/sync")
    for limit in [1, 120, 201, 300]:
        hits = send("si/search", dict(query="dormant", limit=limit))
        assert [h["name"] for h in hits] == ["dormant_active_identifier"], (limit, hits[:5])

    def token(line, name, occurrence=0, path=c):
        return spot(line, name, occurrence, path)

    def position(*args):
        return token(*args)["position"]

    def rename(query, target="unique_new_name"):
        return send("textDocument/rename", dict(**query, newName=target))

    def starts(locations):
        return [x["range"]["start"] for x in locations]

    def edits(query):
        assert send("textDocument/prepareRename", query)["range"]["start"] == query["position"]
        plan = rename(query)
        assert len(plan["changes"]) == 1, plan
        return starts(next(iter(plan["changes"].values())))

    def site(line, name="choose", occurrence=0):
        return token(line, name, occurrence, cpp)

    assert edits(site(9, "init")) == [site(n, "init")["position"] for n in (7, 9)]
    assert edits(site(1)) == [site(n)["position"] for n in (1, 4)]
    for n in (1, 2, 3):
        assert starts(send("textDocument/definition", site(n+3))) == [site(n)["position"]]
    routes = [site(n, "routed") for n in (14, 15, 16, 17)]
    for i in range(2):
        call = site(18, "routed", i)
        assert starts(send("textDocument/definition", call)) == [routes[i+2]["position"]]
        assert starts(send("textDocument/declaration", call)) == [routes[i]["position"]]
        assert edits(call) == [routes[i]["position"], routes[i+2]["position"], call["position"]]
    ambiguous = site(21, "ambiguous")
    for query in [ambiguous, site(19, "ambiguous")]:
        assert send("textDocument/prepareRename", query) is None
        assert rename(query) is None

    for i in (0, 1):
        for name, nth in [("value", i+1), ("ping", i)]:
            use = site(24, name, nth)
            decl = site(22+i, name)["position"]
            assert starts(send("textDocument/definition", use)) == [decl]
            assert edits(use) == [decl, use["position"]]
    assert edits(site(25, "qualified")) == [site(n, "qualified")["position"] for n in (25, 26)]
    assert rename(site(27, "alone")) is None
    unknown = site(31, "mixed", 1)
    for method in ["definition", "declaration"]:
        assert sorted(p["line"] for p in starts(send("textDocument/" + method, unknown))) == [28, 29]
    assert send("si/context", unknown)["candidates"] == 2
    assert len(send("textDocument/prepareCallHierarchy", unknown)) == 2
    for query in [site(29, "mixed"), site(30, "mixed"), unknown]:
        assert send("textDocument/prepareRename", query) is None
        assert rename(query) is None
    assert edits(site(35, "defaults")) == [site(n, "defaults")["position"] for n in (32, 33, 35)]
    for line, name, occurrence in [(36, "Baz", 0), (38, "Baz", 0), (39, "Reopened", 0), (40, "Reopened", 0),
                                   (42, "Built", 0), (42, "Built", 1), (43, "Built", 1)]:
        query = site(line, name, occurrence)
        assert send("textDocument/prepareRename", query) is None
        assert rename(query) is None
    assert edits(site(44, "SimpleName")) == [site(n, "SimpleName")["position"] for n in (44, 45)]
    assert edits(site(46, "member_count")) == [site(46, "member_count")["position"]]
    for i in (0, 1):
        uses = [site(47+i, "member_count", n) for n in (0, 1)] + [site(49, "member_count", i)]
        assert starts(send("textDocument/definition", uses[1])) == [uses[0]["position"]]
        assert edits(uses[1]) == [q["position"] for q in uses]
    for query in [site(n, "val") for n in (50, 51, 52)] + [site(55, "compete")]:
        assert send("textDocument/prepareRename", query) is None
        assert rename(query) is None
    assert starts(send("textDocument/definition", site(56, "match", 1))) == [site(56, "match")["position"]]
    global_count, field_count = site(58, "device_count"), site(59, "device_count")
    for decl, use in [(field_count, site(59, "device_count", 1)), (global_count, site(60, "device_count"))]:
        assert starts(send("textDocument/definition", use)) == [decl["position"]]
        assert edits(use) == [decl["position"], use["position"]]
    assert edits(token(12, "chosen")) == [position(n, "chosen") for n in (12, 14, 15)]
    counter = token(1, "counter")
    uses = [position(2, "counter", i) for i in (0, 1)] + [position(6, "counter", 1), position(11, "counter")]
    refs = send("textDocument/references", {**counter, "context": {"includeDeclaration": False}})
    assert starts(refs) == uses, refs
    assert starts(send("textDocument/documentHighlight", counter)) == [counter["position"], *uses]
    assert edits(counter) == [counter["position"], *uses]
    assert rename(counter, "hidden") is None
    assert rename(counter, "twice") is None
    assert rename(counter, "class") is None
    assert rename(token(11, "hidden"), "counter") is None  # Would capture a global use.
    assert rename(token(11, "hidden"), "initial_exclusion_marker") is not None  # Unrelated global.
    # didChange can precede source-onsight/buffers by hundreds of milliseconds.
    doc = dict(uri=cpp.as_uri())
    source = cpp.read_text(encoding="utf8")
    send("textDocument/didOpen", dict(textDocument=dict(**doc, version=1, text=source)), notify=True)
    dirty = source + "int other() { return counter; }"
    send("textDocument/didChange", dict(textDocument=dict(**doc, version=2), contentChanges=[dict(text=dirty)]), notify=True)
    assert send("textDocument/prepareRename", counter) is None
    assert rename(counter) is None
    send("textDocument/didClose", dict(textDocument=doc), notify=True)
    assert rename(token(6, "counter")) is None
    assert edits(token(10, "named", 1)) == [position(10, "named", 1)]
    item = send("si/context", counter)["data"]
    related = send("source-onsight/related", dict(item=item, mode="references"))
    assert starts([r["site"] for r in related]) == uses, related
    fields = []
    for i in (0, 1):
        query = token(5, "state", i)
        decl = position(3+i, "state")
        assert starts(send("textDocument/definition", query)) == [decl]
        assert edits(query) == [decl, query["position"]]
        fields.append(send("si/context", query)["data"]["symbolId"])
    assert fields[0] != fields[1]
    project = send("si/symbols", dict(offset=0, limit=2000))["items"]
    named = next(r for r in project if r["name"] == "named")
    assert send("si/place", named)["range"]["start"] == position(10, "named", 1)

    calls = [position(8, "once", i) for i in (0, 1)]
    for direction, query in [("callers", token(7, "once")), ("callees", token(8, "two_calls"))]:
        row = send("si/relation", dict(**query, direction=direction, sites=True))["entries"][0]
        assert starts(row["sites"]) == calls, row
        item = send("textDocument/prepareCallHierarchy", query)[0]
        method = "incomingCalls" if direction == "callers" else "outgoingCalls"
        ranges = send("callHierarchy/" + method, dict(item=item))[0]["fromRanges"]
        assert [r["start"] for r in ranges] == calls, ranges

    # Graph numbers and line numbers can both change. Rebind by semantic
    # identity, even when a previously queried line contains the wrong overload.
    item = send("textDocument/prepareCallHierarchy", site(2))[0]
    cpp.write_text("void added() {}\n" + cpp.read_text(encoding="utf8"), encoding="utf8")
    send("si/sync")
    callers = send("callHierarchy/incomingCalls", dict(item=item))
    assert [r["from"]["name"] for r in callers] == ["test_double"], callers
    assert item["data"]["symbolId"] == send("si/context", site(3))["data"]["symbolId"]
    # An unchanged file must retain its wide byte columns across incremental relinks.
    assert edits(counter) == [counter["position"], *uses]
    print("Precise UTF-16 sites, stable symbol identity, rename isolation and visible search passed.")
