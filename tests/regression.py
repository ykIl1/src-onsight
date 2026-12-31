"""Portable tests for the shipped backend. Run from the Source Onsight folder with npm test."""
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import sys
import tempfile
import threading

HERE = Path(__file__).resolve().parent
BIN = Path(sys.argv[1]).resolve() if len(sys.argv)>1 else HERE.parent/'bin'/'source-onsight-engine.exe'

def probe(name):
    return json.loads(sp.check_output([sys.executable,HERE/name,BIN],timeout=90))

def original():
    data = probe('scope_norn.py')
    cases = data['lsp']['definitions']
    assert len(cases)==9
    for case in cases:
        assert [loc['range']['start']['line']+1 for loc in case['locations']]==[case['expected_line']],case
    assert data['search']['udi'][0]['name']=='uart_dma_init'
    assert {s['name'] for s in data['search']['dma uart']}=={'uart_dma_init','uart_dma_stop'}
    assert data['assembly']['files']==2
    assert data['assembly']['callers uart_dma_init'][0]['name']=='start_here'
    print('Scope 9/9, Norn fuzzy search and assembly to C passed.')
    data = probe('norn_probe.py')
    calls = [l.split('\t') for l in data['c']['cli_calls']]
    assert {(l[2],l[5],l[6]) for l in calls} == {
        (name,'hit','a.c') for name in ['normal','compact','wrapped','spaced','via_macro','via_table']
    } | {('other','hit','b.c')},calls
    assert {l[-2] for l in calls} == {'ROUTE','run','-'}
    assert not data['c']['query']['find disabled']['results']
    assert data['c']['lsp']['definitions']['a.c:17:hit'][0]['range']['start']['line']==15
    assert data['cpp']['lsp']['definitions']['probe.cpp:12:state'][0]['range']['start']['line']==9
    print('Static linkage, inactive code, callbacks, macros and C++ field lookup passed.')

def compilation_context(root, send, spot):
    header = root/'portable.h'
    header.write_text('static inline int sample_fn(void) { return 1; }\n')
    for file in ['a.c', 'b.c', 'z.cpp']:
        (root/file).write_text('#include "portable.h"\nint test_'+file[0]+'(void) {\n' +
                               ' return sample_fn();\n}\n')
    (root/'low.S').write_text('jump_here:\n bl sample_fn\n')
    (root/'link_target.c').write_text('int build_target(void);\nint call_target(void) { return build_target(); }\n')
    for name in ['first_target.c', 'second_target.c']:
        (root/name).write_text('int build_target(void) { return 7; }\n')
    # Independent target copies of an external C definition. Even an
    # exact definition outside the original 100 rows must not eject one.
    for n in range(102):
        (root/f'variant_{n:03}.c').write_text('void common_target(void) { }\n')
    with tempfile.TemporaryDirectory() as staging:
        db = Path(staging)/'compile_commands.json'
        def select(unit, *targets):
            commands=[dict(directory=str(root), file=path,
                arguments=['cc','-I.', '-DVALUE=1', '-c',path]) for path in [unit,'low.S','link_target.c',*targets]]
            commands.append(dict(directory=str(root),file='a.c',arguments=['cc','-x','assembler-with-cpp','a.c']))
            db.write_text(json.dumps(commands))
            send('si/sync',{'navigationDatabase':str(db)})
        select('z.cpp','second_target.c')
        def files(at):
            return [s['file'] for s in send('source-onsight/resolve',at) if not s['declaration']]
        binding=spot(2,'build_target',path=root/'link_target.c')
        assert files(binding)==['second_target.c','first_target.c'],files(binding)
        first100=files(spot(1,'common_target',path=root/'variant_101.c'))
        assert len(first100)==100 and first100[0]=='variant_000.c',first100[:3]
        point = spot(1,'sample_fn',path=header)
        target = send('source-onsight/resolve',point)[0]
        params = dict(point,item=target['data'],limit=2,siteLimit=2,sites=True)
        probes = lambda:send('source-onsight/contextSites',params)
        assert probes()[0]['uri'].endswith('/z.cpp'),probes()
        assert not any(u['uri'].endswith(('.S','/a.c')) for u in probes())
        for mode in ['references','callers']:
            def sites(**kwargs):
                q = dict(params,mode=mode,direction=mode,**kwargs)
                if mode=='references':
                    return [r['site'] for r in send('source-onsight/related',q)]
                return [l for r in send('si/relation',q)['entries'] for l in r['sites']]
            first = sites()
            full = sites(compileContext=True)
            assert len(first)==2 and first==full[:2] and len(full)==3, (mode,first,full)
            assert full[2]['compileContext']=='extra' and full[2]['uri'].endswith('/z.cpp'), full
            assert not any(s['uri'].endswith('/z.cpp') for s in sites(compileContext=True,excludedSymbols=['test_z']))
        select('b.c','first_target.c','second_target.c')
        assert files(binding)==['first_target.c','second_target.c']
        assert probes()[0]['uri'].endswith('/b.c'),probes()
        assert not any(s['uri'].endswith('/b.c') for s in send('source-onsight/contextSites',dict(params,excludedSymbols=['test_b'])))
        # A macro's compiled expansion site alone does not establish a
        # call to this target. Keep it available, without promoting it.
        (root/'y_proxy.c').write_text('#include "portable.h"\n#define FORWARD() sample_fn()\n'
                                      'int wrapper(void) { return FORWARD(); }\n')
        select('y_proxy.c')
        params['item']=send('source-onsight/resolve',point)[0]['data']
        q=dict(params,direction='callers',compileContext=True)
        callers=send('si/relation',dict(q,siteLimit=30))['entries']
        assert any(r['name']=='wrapper' and r.get('viaMacro')=='FORWARD' for r in callers),callers
        short=send('si/relation',q)['entries']
        assert not any(r['name']=='wrapper' for r in short),short
        # Compiling a source file does not identify an unknown template
        # receiver. A positively bound member at the next site should pass.
        (root/'lib.hpp').write_text('struct Left { int length() { return 1; } };\n'
                                    'struct Right { int length() { return 2; } };\n')
        (root/'one.cpp').write_text('#include "lib.hpp"\n'
            'int first(Left x) { return x.length() + x.length() + x.length(); }\n')
        (root/'two.cpp').write_text('#include "lib.hpp"\n'
            'template <class T> int mystery(T x) { return x.length(); }\n'
            'int known(Left y) { return y.length(); }\n')
        select('two.cpp')
        use=spot(1,'length',path=root/'lib.hpp')
        item=send('source-onsight/resolve',use)[0]['data']
        q=dict(use,item=item,direction='callers',mode='references',sites=True,limit=2,siteLimit=2,compileContext=True)
        assert [e['name'] for e in send('si/relation',q)['entries']]==['first','known']
        assert [r['owner']['name'] for r in send('source-onsight/related',q)]==['first','first','known']
        send('si/sync',{'navigationDatabase':None})
        assert len(send('si/relation',dict(params,direction='callers'))['entries'])==2
    print('Translation-unit ranking, assembly exclusion, page preservation and build switch passed.')

def extended(root):
    from bindings import check_bindings
    from reference_roles import check_reference_roles
    source = ('int g;\n'
              'int read(int x) { /* 中文😀 */ { int x=1; x++; } return x+x; }\n'
              'int after(void) { {int g=3; g++;} return g; }\n'
              'void Reset(void);\n'
              'void dispatch(void) { Reset(); }\n'
              'int take(int n) { return n; }\n'
              'int siblings(int n) { { int n=0; take(n); } { int n=1; take(n); } return n; }\n'
              '#include "font_kerning.h"\n#include "file.xml"\n'
              '#if 0\nint g;\n#endif\n'
              '#define CHECK(x) /**/\n'
              'int tested(int n) { CHECK(n); return n; }\n')
    file = root/'mixed.c'
    file.write_text(source,encoding='utf8')
    table = root/'callbacks.c'
    table.write_text('#define DEVICE_API(c, n) const STRUCT_SECTION_ITERABLE(Z_DEVICE_API_TYPE(c), n)\n'
                     'struct port_driver_api { int (*run_task)(int); };\n'
                     'int invoke(const struct port_driver_api *api) { return api->run_task(2); }\n'
                     'static int handle(int v) { return v; }\n'
                     'static DEVICE_API(port, first) = {\n'
                     '  .run_task = handle,\n'
                     '#if 0\n .run_task = inactive,\n#endif\n'
                     '};\n',encoding='utf8')
    vectors = root/'vectors.S'
    vectors.write_text('SECTION_FUNC(TEXT, irq)\n.Lresume:\n bl invoke\n',encoding='utf8')
    skipped = ['build/test.c','DEBUG/b.c','fonts/item.c','.vscode/s.c',
               'UNPACK_TPK_NLD/test.S','lv_font_24.c','a-font10.c','font_kerning.h','file.xml']
    for rel in skipped:
        path = root/rel
        path.parent.mkdir(parents=True,exist_ok=True)
        path.write_text('int ignoredMarker; int take(int n);',encoding='utf8')
    (root/'mod_gui_font_universal.c').write_text('int retainedMarker;',encoding='utf8')
    asm = root/'startup.S'
    asm.write_text('.global Reset\nReset: bl take\n    cbz r0, .Lexit\n    blx r3\n.Lexit: bx lr\n',encoding='utf8')
    callers_file=root/'filters.c'
    callers_file.write_text('void probe_target(void) {}\nvoid hidden_a(void) {\n'+' probe_target();\n'*24+
        '}\nvoid kept_a(void) { probe_target(); }\nvoid kept_b(void) { probe_target(); }\n')
    p=sp.Popen([BIN,'lsp',root],cwd=root,stdin=sp.PIPE,stdout=sp.PIPE,
        creationflags=getattr(sp,'CREATE_NO_WINDOW',0))
    timer=threading.Timer(40,p.kill)
    timer.start()
    def send(method,params=None,notify=False):
        body={'jsonrpc':'2.0','method':method,'params':params or {}}
        if not notify: body['id']=1
        buf=json.dumps(body).encode()
        p.stdin.write(('Content-Length: %d\r\n\r\n'%len(buf)).encode()+buf)
        p.stdin.flush()
        if notify: return
        while True:
            fields={}
            while True:
                line=p.stdout.readline()
                if not line: raise RuntimeError('LSP stopped during '+method)
                if not line.strip():break
                k,v=line.decode().split(':',1)
                fields[k.lower()]=v.strip()
            response=json.loads(p.stdout.read(int(fields['content-length'])))
            if response.get('id')==1:
                assert 'error' not in response,response
                return response['result']
    def spot(line,target,occ=0,path=file):
        text=path.read_text(encoding='utf-8').splitlines()[line-1]
        import re
        idx=list(re.finditer(r'(?<!\w)'+re.escape(target)+r'(?!\w)',text))[occ].start()
        return dict(textDocument=dict(uri=path.as_uri()),position=dict(line=line-1,character=len(text[:idx].encode('utf-16le'))//2))
    def columns(items):return [it['range']['start']['character'] for it in items]
    defaults = json.loads((HERE.parent/'engine/crates/si-core/src/exclusions.json').read_text(encoding='utf8'))
    rules = {key: defaults[key] for key in ('directories', 'fileSuffixes', 'generatedFonts')}
    extra = root/'skip_at_start.c'
    extra.write_text('int initial_exclusion_marker;\n')
    try:
        initial = {**rules, 'fileSuffixes': [*rules['fileSuffixes'], '_at_start.c']}
        send('initialize',dict(rootUri=root.as_uri(),capabilities={},initializationOptions={'indexExclusions':initial}))
        send('initialized',notify=True)
        send('si/sync')
        assert not send('si/search',{'query':'initial_exclusion_marker'})
        send('si/sync',{'indexExclusions':rules})
        assert send('si/search',{'query':'initial_exclusion_marker'})
        def check_exclusions():
            assert not send('si/search',dict(query='ignoredMarker'))
            assert send('si/search',dict(query='retainedMarker'))[0]['name']=='retainedMarker'
        check_exclusions()
        args=dict(textDocument={'uri':callers_file.as_uri()},position={'line':0,'character':5},
                  item={'file':'filters.c','line':1,'name':'probe_target'},excludedSymbols=['hidden_a'])
        refs=send('source-onsight/related',dict(**args,mode='references',limit=2))
        assert {e['owner']['name'] for e in refs}=={'kept_a','kept_b'},refs
        calls=send('si/relation',dict(**args,direction='callers',sites=True,siteLimit=2))['entries']
        assert {e['name'] for e in calls}=={'kept_a','kept_b'},calls
        assert len(send('source-onsight/related',dict(**args,mode='references',limit=1)))==1
        print('Reference and caller exclusions precede truncation.')
        assert send('textDocument/definition',spot(14,'n',1))[0]['range']['start']==spot(14,'n')['position']
        targets=send('si/relation',{**spot(3,'invoke',path=table),'direction':'callees'})['entries']
        assert [(e['name'],e['through']) for e in targets if e.get('through')]==[('handle','run_task')],targets
        callers=send('si/relation',{**spot(3,'invoke',path=table),'direction':'callers'})['entries']
        assert [(e['name'],e['lines']) for e in callers]==[('irq',[3])],callers
        print('No-op macro arguments, typed callback tables and assembly entry macros passed.')
        for rel in skipped:
            send('textDocument/didSave',{'textDocument':{'uri':(root/rel).as_uri()}},notify=True)
        check_exclusions()
        assert not send('source-onsight/resolve',spot(1,'take',path=root/skipped[0]))
        print('Ignored files and directories stay excluded on include, open and save.')
        a,b,c,d,e=[spot(2,'x',i) for i in range(5)]
        for ask,decl in [(c,b),(d,a),(e,a)]:
            assert send('textDocument/definition',ask)[0]['range']['start']==decl['position']
        for ask,refs in [(c,[b,c]),(d,[a,d,e])]:
            want=[x['position']['character'] for x in refs]
            assert columns(send('textDocument/references',{**ask,'context':{'includeDeclaration':True}}))==want
            assert columns(send('textDocument/documentHighlight',ask))==want
            edits=send('textDocument/rename',{**ask,'newName':'replacement'})['changes']
            assert columns(next(iter(edits.values())))==want
        for occurrence,decl in [(2,1),(4,3),(5,0)]:
            assert send('si/context',spot(7,'n',occurrence))['range']['start']==spot(7,'n',decl)['position']
        global_refs=send('textDocument/references',{**spot(1,'g'),'context':{'includeDeclaration':False}})
        assert [r['range']['start'] for r in global_refs]==[spot(3,'g',2)['position']],global_refs
        assert not send('source-onsight/resolve',{**c,'position':dict(line=2**32-1,character=1)})
        doc = {'uri':file.as_uri()}
        tokens=send('textDocument/semanticTokens/full',{'textDocument':doc})['data']
        line=column=0
        positions=set()
        for i in range(0,len(tokens),5):
            dl,dc,length,_,_=tokens[i:i+5]
            line+=dl
            column=dc if dl else column+dc
            positions.add((line,column,length))
        for point in [a,b,c,d,e,spot(3,'g',2),spot(6,'take')]:
            pos=point['position']
            assert (pos['line'],pos['character'],4 if pos['line']==5 else 1) in positions,point
        entries=send('source-onsight/fileSymbols',{'textDocument':doc})
        assert {e['name'] for e in entries} >= {'read','after','take','g'}
        locals_=send('si/locals',{'textDocument':doc})
        xs=[x for x in locals_ if x['function']=='read' and x['name']=='x']
        assert len(xs)==2,xs
        for x in xs:
            uses=send('source-onsight/localUses',{'textDocument':doc,'position':x['range']['start']})
            assert [u['site']['range']['start'] for u in uses]==[t['position'] for t in ([d,e] if x['kind']=='parameter' else [c])],uses
        print('File symbol tree and shadowed parameter/local use positions passed.')
        send('textDocument/didOpen',{'textDocument':{**doc,'text':source,'version':1}},notify=True)
        def place():
            return send('si/place',dict(file='mixed.c',line=6,name='take'))['range']['start']
        assert place()==spot(6,'take')['position']
        dirty='/* 中文😀 */ '+source.replace('\n','\r\n').replace('int take(', '/* 😀 */ int take(')
        send('textDocument/didChange',{'textDocument':{**doc,'version':2},'contentChanges':[{'text':dirty}]},notify=True)
        assert place()==dict(line=5,character=len('/* 😀 */ int '.encode('utf-16le'))//2)
        assert send('textDocument/rename',{**c,'newName':'unsafe'}) is None
        send('textDocument/didClose',{'textDocument':doc},notify=True)
        assert place()==spot(6,'take')['position']
        global_edit=send('textDocument/rename',{**spot(1,'g'),'newName':'renamed'})['changes']
        assert [edit['range']['start'] for edit in next(iter(global_edit.values()))]==[spot(1,'g')['position'],spot(3,'g',2)['position']]
        print('UTF-16 columns, references, highlights, rename and adjacent scopes passed.')
        reset=spot(2,'Reset',path=asm)
        assert send('textDocument/definition',spot(5,'Reset'))[0]['uri'].endswith('/startup.S')
        assert send('textDocument/definition',spot(3,'.Lexit',path=asm))[0]['range']['start']['line']==4
        def neighbors(direction):
            return [e['name'] for e in send('si/relation',{**reset,'direction':direction})['entries']]
        assert neighbors('callers')==['dispatch'],neighbors('callers')
        assert neighbors('callees')==['take'],neighbors('callees')
        asm.write_text('Reset: bl read\n    bx lr\n',encoding='utf8')
        send('textDocument/didSave',{'textDocument':{'uri':asm.as_uri()}},notify=True)
        assert neighbors('callees')==['read'],neighbors('callees')
        assert send('si/status')['cache'].endswith(('\\cache','/cache'))
        assert (root/'.source-onsight').is_dir() and not (root/'.norn').exists()
        print('C to assembly, local labels, jumps, register filtering and incremental saves passed.')
        send('textDocument/didOpen',{'textDocument':{**doc,'text':source,'version':3}},notify=True)
        edited=source+'int in_memory_only(int param) { int temp=param; return temp; }\n'
        send('textDocument/didChange',{'textDocument':{**doc,'version':4},'contentChanges':[{'text':edited}]},notify=True)
        send('source-onsight/buffers',{'changes':[{**doc,'dirty':True}]},notify=True)
        assert any(r['name']=='in_memory_only' for r in send('si/search',{'query':'in_memory_only'}))
        assert any(r['name']=='temp' for r in send('si/locals',{'textDocument':doc}))
        assert file.read_text(encoding='utf8')==source
        send('textDocument/didClose',{'textDocument':doc},notify=True)
        assert not send('si/search',{'query':'in_memory_only'})
        types=root/'types.c'
        tdoc={'uri':types.as_uri()}
        def save_types(source):
            types.write_text(source,encoding='utf8')
            send('textDocument/didSave',{'textDocument':tdoc},notify=True)
        def instances():
            params={'textDocument':tdoc,'mode':'instances','item':{'file':'types.c','name':'Motor','line':1}}
            return {e['name'] for e in send('source-onsight/related',params)}
        chain='struct Motor { int speed; };\ntypedef struct Motor EngineA;\ntypedef EngineA EngineB;\ntypedef EngineB EngineC;\n'
        save_types(chain+'EngineC current_motor;\n')
        assert instances()=={'current_motor'},instances()
        save_types(chain+'EngineB next_motor;\n')
        assert instances()=={'next_motor'},instances()
        save_types(chain)
        assert not instances()
        print('Multi-level typedef instance addition, change and removal passed.')
        send('si/sync',{'maxIndexFileSize':65536})
        save_types('int size_marker;\n')
        assert send('si/search',{'query':'size_marker'})
        save_types('int size_marker;\n'+' '*70000)
        assert not send('si/search',{'query':'size_marker'})
        assert send('si/status')['skipped']==1
        send('si/sync',{'maxIndexFileSize':0})
        assert send('si/search',{'query':'size_marker'})
        send('si/sync',{'maxIndexFileSize':65536})
        save_types('int small_again;\n')
        assert send('si/search',{'query':'small_again'})
        assert send('si/status')['skipped']==0
        print('Size limit changes, oversized saves and shrink recovery passed.')
        def marker(name):
            return any(r['name']==name for r in send('si/search',{'query':name}))
        fixtures = {
            'build/allow.c':'restored_build_marker', 'sdk/test/nested.c':'nested_exclusion_marker',
            'other/sdk/test/keep.c':'retained_path_marker', 'src/Generated/file.h':'directory_marker',
            'data_generated.c':'suffix_marker', 'lv_font_12.c':'font_source_marker', 'file.xml':'xml_marker'
        }
        for rel, name in fixtures.items():
            path = root/rel
            path.parent.mkdir(parents=True,exist_ok=True)
            path.write_text(f'int {name};\n')
        custom = dict(directories=['generated'],paths=['sdk/test'],fileSuffixes=['_generated.c'],generatedFonts=False)
        send('si/sync',{'indexExclusions':custom})
        for rel, name in fixtures.items():
            assert marker(name)==(name in {'restored_build_marker','retained_path_marker','font_source_marker','xml_marker'}),rel
        excluded = {'uri':(root/'data_generated.c').as_uri()}
        send('workspace/didChangeWatchedFiles',{'changes':[{**excluded,'type':2}]},notify=True)
        send('textDocument/didSave',{'textDocument':excluded},notify=True)
        assert not marker('suffix_marker') and not send('source-onsight/fileSymbols',{'textDocument':excluded})
        send('si/sync',{'indexExclusions':dict(directories=[],paths=[],fileSuffixes=[],generatedFonts=False)})
        assert all(marker(name) for name in fixtures.values())
        send('si/sync',{'indexExclusions':rules})
        assert marker('suffix_marker') and marker('directory_marker') and marker('nested_exclusion_marker')
        assert not any(marker(name) for name in ('restored_build_marker','xml_marker','font_source_marker'))
        print('Startup, live replacement, includes, watcher, empty lists and default restoration passed.')
        compilation_context(root, send, spot)
        check_bindings(root, send, spot)
        check_reference_roles(root, send, spot)
        force=send('source-onsight/rebuild')
        assert force['parsed']==force['files'] and force['parsed']>0,force
        print('Unsaved buffer, discard and forced native rebuild passed.')
        send('shutdown')
        send('exit',notify=True)
        p.wait(timeout=5)
    finally:
        timer.cancel()
        if p.poll() is None: p.kill();p.wait()

if __name__=='__main__':
    from scheduler import scheduling
    original()
    scheduling(BIN)
    with tempfile.TemporaryDirectory(prefix='source-onsight-') as tmp: extended(Path(tmp))
