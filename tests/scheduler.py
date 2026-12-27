"""Exercise ordering through actual JSON-RPC pipes without latency thresholds."""
import json
from pathlib import Path
import subprocess
import tempfile
import threading


def scheduling(binary):
    with tempfile.TemporaryDirectory(prefix='source-onsight-scheduler-') as directory:
        root = Path(directory)
        large, other = root/'large.c', root/'other.c'
        before = 'int a(void) {return 0;}\nint b(void) {return 1;}\nint entry(void) {return a();}\n'
        before += ''.join(f'int pad{i}(int x) {{return x + x;}}\n' for i in range(5000))
        large.write_bytes(before.encode())
        other.write_bytes(b'int separate(void) {return 0;}\nint use(void) {return separate();}\n')
        doc = {'uri': large.as_uri()}
        caller = root/'caller.c'
        caller.write_bytes(b'int call(void) {return entry();}\n')
        cross = dict(textDocument=dict(uri=caller.as_uri()),position=dict(line=0,character=24))
        def frame(method, params, seq=None):
            data = dict(jsonrpc='2.0', method=method, params=params)
            if seq is not None:
                data['id'] = seq
            buf = json.dumps(data).encode()
            return ('Content-Length: %d\r\n\r\n'%len(buf)).encode()+buf

        proc = subprocess.Popen([binary,'lsp','--no-cache',root], cwd=root, stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        timer=threading.Timer(45, proc.kill)
        timer.start()

        def send(*frames):
            proc.stdin.write(b''.join(frames))
            proc.stdin.flush()

        def receive(ids, *, build=False):
            replies, changed = {}, []
            activity, progress = None, []
            while len(replies) < len(ids):
                headers = {}
                while True:
                    line = proc.stdout.readline()
                    if not line:
                        raise RuntimeError('LSP exited early')
                    if not line.strip():
                        break
                    k, v = line.decode().split(':', 1)
                    headers[k.lower()] = v.strip()
                msg = json.loads(proc.stdout.read(int(headers['content-length'])))
                # Short batches can finish without any activity messages.
                # Visible ones must be balanced before the update is published.
                if msg.get('method') == 'source-onsight/indexActivity':
                    event = msg['params']
                    if event['active']:
                        assert activity is None or (activity['files'] is None and event['files'] is not None), event
                        activity = event
                    else:
                        assert activity is not None, event
                        activity = None
                if msg.get('method') == 'si/progress':
                    assert build and activity is None, msg
                    progress.append(msg['params'])
                if 'id' in msg:
                    assert msg['id'] in ids, msg
                    replies[msg['id']] = msg
                if msg.get('method') == 'source-onsight/changed':
                    assert activity is None, activity
                    changed.append((list(replies), msg['params']))
            assert activity is None, activity
            if build:
                # Restoring the single editor buffer must not restart the
                # progress bar with a one-file denominator.
                assert progress and progress[-1]['phase']=='done', progress
                assert all(event['total']==3 for event in progress), progress
            return replies, changed

        def edit(version, text):
            return frame('textDocument/didChange',dict(textDocument=dict(**doc,version=version),contentChanges=[dict(text=text)]))

        def version(reply):
            rows=reply['versions']
            return next(v for k,v in rows.items() if k.endswith('/large.c'))

        try:
            send(frame('initialize',dict(rootUri=root.as_uri(),capabilities={}),1),frame('initialized',{}),frame('si/sync',{},2))
            initial=receive([1,2],build=True)[0][2]['result']
            send(frame('textDocument/didOpen',dict(textDocument=dict(**doc,version=1,text=before))),
                 edit(2,before.replace('return a()', 'return b()')),
                 frame('source-onsight/buffers',dict(changes=[dict(**doc,dirty=True,version=2)])),
                 frame('textDocument/definition',dict(textDocument=dict(uri=other.as_uri()),position=dict(line=1,character=23)),3),
                 frame('si/search',dict(query='pad'),4),frame('$/cancelRequest',dict(id=4)),
                 frame('textDocument/definition',dict(textDocument=doc,position=dict(line=2,character=24)),5),
                 frame('si/status',{},6))
            replies, changed = receive([3,4,5,6])
            assert replies[3]['result'][0]['range']['start']['line']==0
            assert changed and 3 in changed[0][0] and 5 not in changed[0][0], changed
            assert replies[4]['error']['code']==-32800, replies[4]
            assert replies[5]['result'][0]['range']['start']['line']==1, replies[5]
            status=replies[6]['result']
            assert version(status)==2 and status['generation']>initial['generation']
            # A positioned request is a barrier even before the client's debounce timer.
            send(edit(3,before),frame('textDocument/definition',dict(textDocument=doc,position=dict(line=2,character=24)),7),
                 frame('si/status',{},8))
            replies,_=receive([7,8])
            assert replies[7]['result'][0]['range']['start']['line']==0
            assert version(replies[8]['result'])==3
            # A pending edit to the target document must be committed even
            # when the navigation originated in an unchanged file.
            send(edit(4,'\n'*9+before),frame('textDocument/definition', cross, 10))
            replies, _=receive([10])
            assert replies[10]['result'][0]['range']['start']=={'line':11, 'character':4},replies[10]
            send(frame('source-onsight/rebuild',{},11))
            ready = receive([11],build=True)[0][11]['result']
            assert version(ready)==4
            send(frame('textDocument/definition',cross,12))
            assert receive([12])[0][12]['result'][0]['range']['start']['line']==11
            # Check stale queued updates and stale queued buffer removals.
            send(edit(5,before), frame('source-onsight/buffers',dict(changes=[dict(**doc,dirty=True,version=5)])),
                 edit(7,'\n'*2+before),edit(6,before),
                 frame('source-onsight/buffers',dict(changes=[dict(**doc,dirty=True,version=7)])),
                 frame('source-onsight/buffers',dict(changes=[dict(**doc,dirty=False,version=6)])),
                 frame('si/status',{},13),frame('textDocument/definition',cross,14))
            replies,_=receive([13,14])
            assert version(replies[13]['result'])==7
            assert replies[14]['result'][0]['range']['start']['line']==4
            # A batch carries positions on the children, with no top-level URI.
            child=dict(textDocument=doc,position=dict(line=2,character=5),direction='callees',sites=True)
            send(edit(8,before.replace('return a()', 'return b()')),
                 frame('source-onsight/relationBatch',dict(requests=[child]),15))
            batch=receive([15])[0][15]['result'][0]
            assert batch['entries'][0]['name']=='b',batch
            assert batch['entries'][0]['sites'][0]['range']['start']==dict(line=2,character=24),batch
            send(frame('si/relation',child,16))
            assert receive([16])[0][16]['result']==batch
            # Restored editor sessions can open unsaved files without an
            # intervening didChange. A rebuild must keep their text and version.
            restored = 'int restored(int x) { return x; }\n'
            send(frame('textDocument/didClose',dict(textDocument=doc)),
                 frame('textDocument/didOpen',dict(textDocument=dict(**doc,version=1,text=restored))),
                 frame('textDocument/documentSymbol',dict(textDocument=doc),17),
                 frame('source-onsight/rebuild',{},18))
            replies,_=receive([17,18],build=True)
            assert replies[17]['result'][0]['name']=='restored',replies[17]
            assert version(replies[18]['result'])==1
            # Decoration providers also combine graph positions with text.
            changed_text = '\n\nint changed(int y) {return y;}\n'
            send(edit(2,changed_text),frame('textDocument/semanticTokens/full',dict(textDocument=doc),19),
                 frame('si/status',{},20))
            replies,_=receive([19,20])
            tokens=replies[19]['result']['data']
            assert tokens and tokens[0]==2 and version(replies[20]['result'])==2,replies
            # Directives in one translation unit can change active branches
            # of another source even without mentioning the requested name.
            target=dict(uri=other.as_uri())
            branches='#if FEATURE_W\nint hidden_fn(void) {return 1;}\n#else\nint shown_fn(void) {return 2;}\n#endif\n'
            origin='#define FEATURE_W 1\n#include "other.c"\n'
            spot=dict(textDocument=target,position=dict(line=1,character=6))
            send(frame('textDocument/didOpen',dict(textDocument=dict(**target,version=1,text=branches))),
                 edit(3,origin),frame('si/context',spot,21))
            assert receive([21])[0][21]['result']['name']=='hidden_fn'
            send(edit(4,origin.replace('W 1','W 0')),frame('si/context',spot,22))
            context=receive([22])[0][22]['result']
            assert context.get('inactive')==[2,2],context
            # A document opened *during* the rebuild must not be answered by
            # pairing stale graph records with the new open document's bytes.
            send(frame('textDocument/didClose',dict(textDocument=target)),
                 frame('textDocument/didClose',dict(textDocument=doc)),
                 frame('source-onsight/rebuild',{},23),
                 frame('textDocument/didOpen',dict(textDocument=dict(**doc,version=1,text=restored))),
                 frame('textDocument/documentSymbol',dict(textDocument=doc),24))
            replies,_=receive([23,24],build=True)
            assert replies[24]['result'][0]['name']=='restored',replies[24]['result'][:2]
            send(frame('textDocument/didClose',dict(textDocument=doc)),frame('shutdown',{},9))
            receive([9])
            send(frame('exit',{}))
            assert proc.wait(timeout=10)==0
        finally:
            timer.cancel()
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        print('Snapshot reads, edit barriers, generation, version and queued cancellation passed.')
