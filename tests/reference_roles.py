import re


def check_reference_roles(root, send, spot):
    # Ask Norn for exact token ranges as we do for clangd-only locations.
    # Keep the complete regression set from 173966c, including ambiguous casts.
    cases = [
        ['m[index[i]][j] /* ] */ <<= m[k][l];','m',['write','read']],
        ['m[index[i]][j] = other[i];','i',['read','read']],
        ["(p->buf[select(']', i)])[j]++; --rows[k].buf[i];",'buf',['write','write']],
        ['++rows[k].buf[i]; rows[k].buf[j] = 1;', 'rows',['read','read']],
        ['if (a[i] == a[j] && a[k] >= 0) a[k] -= a[i];','a',['read','read','read','write','read']],
        ['sizeof(a[i]++); sizeof(memset(a, 0, n));','a',['read','read']],
        ['sizeof ++a[i]; sizeof memset(a, 0, n); noexcept(std::memset(a,0,n));','a',['read','read','read']],
        ['return (mask & flags[i]) || check(&flags[i]);','flags',['read','address']],
        ['(uintptr_t)&flags; (unsigned long)&flags[i]; (mask) & flags;', 'flags',['address','address','read']],
        ['(u64)&buf[i]; (uint32)&buf; (DWORD_PTR)&buf;','buf',['address','address','address']],
        ['(const uintptr_t)&buf; (std::uintptr_t)&buf; sizeof(uint64_t) & buf[i];','buf',['address','address','read']],
        ['if (ready) (a[i])++; (a[i]) = n; sizeof a[j]++;','a',['write','write','read']],
        ['get(a[i]) = 1; use(a[i]); // a[i] = 2','a',['read','read',None]],
        ['slot<int>(p->id) = 1; slot<pair<int, long>>(p->id)++;','id',['read','read']],
        ['if (x > (y)++ || i < j && x > (y)++) {}','y',['write','write']],
        ['x++; --x; x |= 3; y = x; take(&x);','x',['write','write','write','read','address']],
        ['std::memcpy((void *) &rows[i].buf[j], p->buf, sizeof(p->buf));','buf',['write','read','read']],
        ['::memmove(buf + 2, buf, n);','buf',['write','read']],
        ['memset((buf + 2), 0, n); memset(((char *)buf + off), 0, n);','buf',['write','write']],
        ['memset((void *)(&buf[i]), 0, n); if (ok) ::memset(buf, 0, n);','buf',['write','write']],
        ['memset(off + buf, 0, n); memset(off + 1 < n ? buf : other, 0, n);','off',['read','read']],
        ['memset(&rows[i].buf[i], i, i);','i',['read','read','read','read']],
        ['memset(rows[i].buf, 0, n);','rows',['read']],
        ['memset(/* dest */ (buf), 0, n); strcpy(buf, src);','buf',['write','write']],
        ['memset(pick(buf), 0, n); memset(other, buf[0], sizeof(buf));','buf',['read','read','read']],
        ['obj.memset(buf, 0, n); custom::memset(buf, 0, n); log_memset(buf);','buf',['read','read','read']],
    ]
    file = root / 'expressions.cpp'
    file.write_text('void expressions(int i, int j, int x) {\n' + '\n'.join(text for text, _, _ in cases) + '\n}\n', encoding='utf8')
    send('si/sync')
    sites, expected = [], []
    for line, (text, name, roles) in enumerate(cases, 1):
        for match in re.finditer(r'\b' + name + r'\b', text):
            sites.append(dict(uri=file.as_uri(), range=dict(
                start=dict(line=line, character=match.start()), end=dict(line=line, character=match.end()))))
        expected.extend(roles)
    assert len(sites) == len(expected)
    actual = send('source-onsight/referenceRoles', dict(sites=sites))
    assert len(actual) == len(expected)
    errors = [(cases[site['range']['start']['line'] - 1][0], wanted, got)
              for site, wanted, got in zip(sites, expected, actual) if got != wanted]
    assert not errors, errors

    # Whitespace within legal C++ template calls cannot change the call
    # graph or make the argument the target of an update to the return value.
    file = root / 'templates.cpp'
    file.write_text('template<bool B> int &slot(int k) { static int i; return i; }\n'
                    'constexpr bool A=true, B=true;\n'
                    'void test(int x) { slot <A && B> (x)++; slot<A && B>(x)++; }\n', encoding='utf8')
    send('si/sync')
    point = spot(1, 'slot', path=file)
    item = send('source-onsight/resolve', point)[0]['data']
    calls = send('source-onsight/related', dict(point, item=item, mode='references'))
    calls = [u for u in calls if u['site']['uri'].endswith('/templates.cpp')]
    assert [u['call'] for u in calls] == [True, True], calls
    arguments = send('source-onsight/related', dict(spot(3, 'x', path=file), mode='references'))
    assert [u['role'] for u in arguments] == ['read', 'read'], arguments

    file = root / 'roles_macros.c'
    file.write_text('struct Status { int flags; }; struct Status packet;\n'
                    '#define CLEAR_FLAGS() do { packet.flags = 0; } while (0)\n'
                    '#define GET_FLAGS() (packet.flags)\n'
                    '#define UNUSED_ARG(x)\n'
                    'int check_status(void) { CLEAR_FLAGS(); UNUSED_ARG(++packet.flags); return GET_FLAGS(); }\n',
                    encoding='utf8')
    send('si/sync')
    point = spot(1, 'packet', path=file)
    item = send('source-onsight/resolve', point)[0]['data']
    rows = send('source-onsight/related', dict(point, item=item, mode='references', membersOnly=True))
    fields = [u['member'] for u in rows]
    assert [(m['name'], m['role']) for m in fields] == [('flags', r) for r in ['write', 'read', 'read']], fields
    assert send('source-onsight/referenceRoles', dict(sites=[m['site'] for m in fields])) == ['write', 'read', 'read']

    # Exercise the regular, member and prefetched paths as well as unsaved
    # changes at exactly the same line and UTF-16 column.
    file = root / 'roles.c'
    text = '''struct Packet { int payload[4]; };
int received;
void record(struct Packet *pkt, int k) {
    /* 😀 */ pkt
        ->payload[k]
        += received;
    memset(
        pkt->payload, 0, sizeof(pkt->payload));
    received = pkt->payload[k];
    consume(&received);
}
'''
    file.write_text(text, encoding='utf8')
    send('si/sync')
    def query(line, name, local=False):
        point = spot(line, name, path=file)
        if not local:
            point['item'] = send('source-onsight/resolve', point)[0]['data']
        return dict(point, mode='references')
    requests = [query(1, 'payload'), query(2, 'received'), query(3, 'pkt', True), query(3, 'k', True)]
    uses = send('source-onsight/relatedBatch', dict(requests=requests))
    assert uses == [send('source-onsight/related', q) for q in requests]
    expected = [['write', 'write', 'read', 'read'], ['read', 'write', 'address'], ['read'] * 4, ['read'] * 2]
    for group, roles in zip(uses, expected):
        assert [row.get('role') for row in group] == roles, group
        assert send('source-onsight/referenceRoles', dict(sites=[row['site'] for row in group])) == roles
    members = send('source-onsight/related', dict(requests[2], membersOnly=True))
    assert [u['member'] for u in members] == [
        dict(name='payload', operator='->', site=row['site'], role=row['role']) for row in uses[0]
    ], members
    doc = dict(uri=file.as_uri())
    send('textDocument/didOpen', dict(textDocument=dict(**doc, version=1, text=text)), notify=True)
    dirty = text.replace('+= received;', '== received;')
    send('textDocument/didChange', dict(textDocument=dict(**doc, version=2), contentChanges=[dict(text=dirty)]), notify=True)
    send('source-onsight/buffers', dict(changes=[dict(**doc, dirty=True, version=2)]), notify=True)
    assert send('source-onsight/related', requests[0])[0]['role'] == 'read'
    assert send('source-onsight/related', dict(requests[2], membersOnly=True))[0]['member']['role'] == 'read'
    send('textDocument/didClose', dict(textDocument=doc), notify=True)
    assert send('source-onsight/related', requests[0])[0]['role'] == 'write'

    # The editor exposes decoded text without a BOM. Bytes on disk need
    # not match it, even when the user just saved the current document.
    source = ('// 中文\r\nstruct State {int value;};\r\n'
              'void store(struct State *s) { s->value = 0; }\r\n')
    for encoding in ['gbk', 'utf-8-sig', 'utf-8']:
        file = root / 'encoded.c'
        file.write_bytes(source.encode(encoding))
        send('si/sync')
        doc = dict(uri=file.as_uri())
        params = dict(textDocument=doc, position=dict(line=2, character=25), mode='references', membersOnly=True)
        for event in [None, 'didOpen', 'didSave', 'didClose']:
            if event:
                item = dict(**doc, text=source, version=1) if event == 'didOpen' else doc
                send('textDocument/' + event, dict(textDocument=item), notify=True)
            rows = send('source-onsight/related', params)
            assert len(rows) == 1 and rows[0]['role'] == 'read', (encoding, event, rows)
            field = rows[0]['member']
            assert field['name'] == 'value' and field['role'] == 'write', (encoding, event, rows)
            assert send('source-onsight/referenceRoles', dict(sites=[field['site']])) == ['write']
    # A reference supplied by clangd in an unopened file is measured from
    # the first visible character, even on the line containing a UTF-8 BOM.
    file = root / 'first_line.c'
    line = 'int ticks; void tick(void) { ++ticks; }'
    file.write_bytes(line.encode('utf-8-sig'))
    send('si/sync')
    start = line.rindex('ticks')
    site = dict(uri=file.as_uri(), range=dict(start=dict(line=0, character=start),
                                             end=dict(line=0, character=start + 5)))
    assert send('source-onsight/referenceRoles', dict(sites=[site])) == ['write']
    point = dict(textDocument=dict(uri=file.as_uri()), position=dict(line=0, character=line.index('ticks')))
    item = send('source-onsight/resolve', point)[0]['data']
    rows = send('source-onsight/related', dict(point, item=item, mode='references'))
    assert len(rows) == 1 and rows[0]['role'] == 'write' and rows[0]['site']['range'] == site['range'], rows
    prepared = send('textDocument/prepareRename', point)
    assert prepared['range']['start'] == point['position'], prepared

    header = root / 'external.h'
    declaration = 'extern int counter_ext;'
    header.write_bytes(declaration.encode('utf-8-sig'))
    file = root / 'external.c'
    file.write_text('#include "external.h"\nint peek(void) { return counter_ext; }\n', encoding='utf8')
    send('si/sync')
    point = spot(2, 'counter_ext', path=file)
    for opened in [False, True]:
        if opened:
            send('textDocument/didOpen', dict(textDocument=dict(uri=header.as_uri(), text=declaration, version=1)), notify=True)
        refs = send('textDocument/references', dict(point, context=dict(includeDeclaration=True)))
        target = next(ref for ref in refs if ref['uri'].endswith('/external.h'))
        changes = send('textDocument/rename', dict(point, newName='new_count'))['changes']
        edit, = changes[target['uri']]
        assert edit['range'] == target['range'], (opened, edit, target)
        a, b = [edit['range'][part]['character'] for part in ['start', 'end']]
        assert declaration[:a] + edit['newText'] + declaration[b:] == 'extern int new_count;'
    send('textDocument/didChange', dict(textDocument=dict(uri=header.as_uri(), version=2),
                                        contentChanges=[dict(text=' ' + declaration)]), notify=True)
    assert send('textDocument/rename', dict(point, newName='new_count')) is None
    send('textDocument/didClose', dict(textDocument=dict(uri=header.as_uri())), notify=True)
    print('Norn reference roles, multiline member positions, batch lookup and live edits passed.')
