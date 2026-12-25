"""Usage: python scope_norn.py PATH_TO_NORN. Test local bindings, symbol search and assembly."""
import os,sys,subprocess as sp,tempfile,hashlib,json,threading,shutil,zipfile
from pathlib import Path
tool=Path(sys.argv[1]).resolve()
here=Path(__file__).resolve().parent
import re
specs=json.loads((here/'scope-cases.json').read_text(encoding='utf8'))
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
        source=(root/'scope.c').read_text(encoding='utf-8').splitlines()
        data={'ready': ready, 'definitions': []}
        for line,word,occurrence,expected in specs:
            positions=list(re.finditer(r'\b'+re.escape(word)+r'\b',source[line-1]))
            col=positions[occurrence-1].start()
            where=pos('scope.c',line,word)
            where['position']['character']=col
            locs=request('textDocument/definition',where) or []
            data['definitions'].append({'line':line,'column':col+1,'symbol':word,'expected_line':expected,'locations':locs})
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
    with tempfile.TemporaryDirectory(prefix='norn-scope-') as work:
        wd=Path(work)
        root=wd/'project'
        root.mkdir()
        shutil.copyfile(here/'scope.c',root/'scope.c')
        result['lsp']=lsp(root,'c')
        result['search']={}
        cmd(['index','project','--out','db'],wd)
        for q in ['udi','dma uart','init dma','uai','uart_d','^uart_.*init$']:
            result['search'][q]=json.loads(cmd(['query','db','search',q],wd))['results']
        shutil.copyfile(here/'boot.s',root/'boot.s')
        meta=json.loads(cmd(['index','project','--out','mixed'],wd))
        result['assembly']={'files':meta['files']}
        for op,sym in [('find','start_here'),('find','done'),('callers','uart_dma_init')]:
            result['assembly'][op+' '+sym]=json.loads(cmd(['query','mixed',op,sym],wd))['results']
    return result

if __name__=='__main__':
    print(json.dumps(test(),ensure_ascii=True,indent=2))
