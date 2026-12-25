"""Run Norn 0.26.0 CLI and stdio LSP tests on a.c/b.c and probe.cpp.
Usage: python norn_probe.py PATH_TO_NORN
Uses no VS Code installation. Only the three test files are copied into a temporary project.
"""
import os,sys,subprocess as sp,tempfile,hashlib,json,threading,shutil,zipfile
from pathlib import Path
tool=Path(sys.argv[1]).resolve()
here=Path(__file__).resolve().parent
def launch(args,wd,**kw):
    return sp.Popen([str(tool),*args],cwd=wd,creationflags=getattr(sp,'CREATE_NO_WINDOW',0),**kw)
def cmd(args,wd):
    p=launch(args,wd,stdout=sp.PIPE,stderr=sp.PIPE)
    try: out,err=p.communicate(timeout=25)
    except sp.TimeoutExpired:
        p.kill();p.wait();raise
    if p.returncode: raise RuntimeError(err.decode('utf-8','replace'))
    return out.decode().strip()
def lsp(root,kind):
    p=launch(['lsp','--no-cache',str(root)],root,stdin=sp.PIPE,stdout=sp.PIPE)
    timer=threading.Timer(25,p.kill);timer.start()
    serial=0
    ready=None
    def send(method,params,req=False):
        nonlocal serial
        msg={'jsonrpc':'2.0','method':method,'params':params}
        if req: serial+=1;msg['id']=serial
        js=json.dumps(msg).encode('utf-8')
        p.stdin.write(('Content-Length: %s\r\n\r\n'%len(js)).encode()+js);p.stdin.flush()
    def receive():
        nonlocal ready
        length=None
        while True:
            h=p.stdout.readline()
            if not h:raise RuntimeError('unexpected EOF from Norn')
            if h==b'\r\n':break
            if h.lower().startswith(b'content-length:'):length=int(h.split(b':')[1])
        msg=json.loads(p.stdout.read(length))
        if msg.get('method')=='si/ready':ready=msg['params']
        return msg
    def request(method,params):
        send(method,params,True)
        while True:
            msg=receive()
            if msg.get('id')==serial:
                if 'error' in msg: raise RuntimeError(msg)
                return msg['result']
    def pos(name,line,word):
        path=root/name
        ch=path.read_text(encoding='utf8').splitlines()[line-1].index(word)
        return dict(textDocument=dict(uri=path.as_uri()),position=dict(line=line-1,character=ch))
    try:
        request('initialize',dict(processId=None,rootUri=root.as_uri(),capabilities={},workspaceFolders=[dict(uri=root.as_uri(),name=kind)]))
        send('initialized',{})
        while ready is None:receive()
        data={'ready':ready,'definitions':{},'hierarchy':{}}
        checks=([('a.c',3,'hit'),('a.c',17,'hit'),('a.c',31,'run'),('b.c',3,'hit')] if kind=='c' else [('probe.cpp',ln,'choose') for ln in [4,5,6]]+[('probe.cpp',9,'init'),('probe.cpp',12,'state')])
        for name,line,word in checks:
            data['definitions'][f'{name}:{line}:{word}']=request('textDocument/definition',pos(name,line,word))
        calls=([('a.c',1,'hit'),('b.c',1,'hit'),('a.c',2,'normal'),('a.c',5,'compact'),('a.c',6,'wrapped'),('a.c',10,'spaced'),('a.c',13,'reg_only'),('a.c',16,'shadow'),('a.c',20,'disabled'),('a.c',24,'ROUTE'),('a.c',25,'via_macro'),('a.c',30,'via_table'),('a.c',33,'name_only'),('b.c',2,'other')] if kind=='c' else [('probe.cpp',4,'test_int'),('probe.cpp',5,'test_double'),('probe.cpp',6,'test_pair'),('probe.cpp',9,'start')])
        for name,line,word in calls:
            items=request('textDocument/prepareCallHierarchy',pos(name,line,word)) or []
            values=[]
            for item in items:
                values.append({'item':item,'in':request('callHierarchy/incomingCalls',{'item':item}),'out':request('callHierarchy/outgoingCalls',{'item':item})})
            data['hierarchy'][f'{name}:{line}:{word}']=values
        request('shutdown',None)
        send('exit',None)
        p.wait(timeout=4)
        def clean(v):
            if isinstance(v,list):return [clean(x) for x in v]
            if isinstance(v,dict):return {k:clean(x) for k,x in v.items()}
            if isinstance(v,str) and v.lower().startswith('file:'):return 'file:///test/'+v.rsplit('/',1)[1]
            if isinstance(v,str) and str(root) in v:return v.replace(str(root),'<root>')
            return v
        return clean(data)
    finally:
        timer.cancel()
        if p.poll() is None:p.kill();p.wait()
def test():
    result={'version':cmd(['--version'],here),'sha256':hashlib.sha256(tool.read_bytes()).hexdigest()}
    with tempfile.TemporaryDirectory(prefix='si-norn-') as work:
        wd=Path(work)
        for kind,files in [('c',['a.c','b.c']),('cpp',['probe.cpp'])]:
            root=wd/kind;root.mkdir()
            for f in files:shutil.copyfile(here/f,root/f)
            db=kind+'-db'
            meta=json.loads(cmd(['index',kind,'--out',db,'--dump-binds'],wd))
            result[kind]={'index':{k:meta[k] for k in ['files','lines','conditions_known','files_with_parse_errors','refs','edges','symbols']},'cli_calls':cmd(['calls',db],wd).splitlines(),'binds':(wd/db/'binds.tsv').read_text(encoding='utf-8').splitlines(),'query':{},'lsp':lsp(root,kind)}
            queries=(['find hit','callers hit','refs hit','find disabled'] + ['callees '+x for x in ['normal','compact','wrapped','spaced','shadow','disabled','reg_only','ROUTE','via_macro','via_table','other','name_only']] if kind=='c' else ['find choose','callees test_int','callees test_double','callees test_pair','callees start'])
            for q in queries:result[kind]['query'][q]=json.loads(cmd(['query',db,*q.split()],wd))
    return result
if __name__=='__main__':
    results=test()
    print(json.dumps(results,ensure_ascii=True,indent=2))

