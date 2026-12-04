# Build rebase cases: Brave patches at an older Chromium -> Chromium 156.
# prep.py WORK OLD_PATCHES_DIR OLD_SRC_DIR OUT   (dirs relative to WORK/brave)
#   1 major:  prep.py WORK old/patches src155 cases
#   6 majors: prep.py WORK old150/patches src150 cases150
import os, sys, json, subprocess, shutil, tempfile
S = sys.argv[1]
B = os.path.join(S, 'brave')
OLDP, NEWP = os.path.join(B, sys.argv[2]), os.path.join(B, 'bc/patches')
SRC155, SRC156 = os.path.join(B, sys.argv[3]), os.path.join(B, 'src')
OUT = os.path.join(B, sys.argv[4]); shutil.rmtree(OUT, ignore_errors=True); os.makedirs(OUT)

def target(patch):
    ps = [l.split()[2][2:] for l in open(patch, encoding='utf-8', errors='replace') if l.startswith('diff --git ')]
    return ps

def gitapply(text, path, patch, extra=()):
    d = tempfile.mkdtemp(dir=S)
    try:
        p = os.path.join(d, path); os.makedirs(os.path.dirname(p), exist_ok=True)
        open(p, 'w', encoding='utf-8', newline='').write(text)
        r = subprocess.run(['git', 'apply', *extra, patch], cwd=d, capture_output=True, text=True)
        if r.returncode != 0: return None
        return open(p, encoding='utf-8', newline='').read()
    finally:
        shutil.rmtree(d)

def read(p):
    try: return open(p, encoding='utf-8', newline='').read()
    except Exception: return None

man = []; stats = {}
def bump(k): stats[k] = stats.get(k, 0) + 1
for name in sorted(os.listdir(OLDP)):
    if not name.endswith('.patch'): continue
    po = os.path.join(OLDP, name)
    ts = target(po)
    if len(ts) != 1: bump('multi-file'); continue
    path = ts[0]
    o, b = read(os.path.join(SRC155, path)), read(os.path.join(SRC156, path))
    if o is None or b is None: bump('no-source'); continue
    on = gitapply(o, path, po)
    if on is None: bump('old-patch-not-on-155'); continue
    pn = os.path.join(NEWP, name)
    if os.path.exists(pn):
        t = gitapply(b, path, pn)
        if t is None: bump('new-patch-not-on-156'); continue
        tk = 'rebased'
    else:
        t, tk = b, 'dropped'
    g = gitapply(b, path, po)
    gr = gitapply(b, path, po, ('-R', '--check')) if g is None else None
    d = os.path.join(OUT, str(len(man))); os.makedirs(d)
    for k, v in (('o', o), ('on', on), ('b', b), ('t', t)): open(os.path.join(d, k), 'w', encoding='utf-8', newline='').write(v)
    # 3-way: base o, ours on (brave), theirs b (upstream)
    for k, v in (('m_o', o), ('m_on', on), ('m_b', b)): open(os.path.join(d, k), 'w', encoding='utf-8', newline='').write(v)
    r = subprocess.run(['git', 'merge-file', '-p', os.path.join(d, 'm_on'), os.path.join(d, 'm_o'), os.path.join(d, 'm_b')], capture_output=True, text=True)
    for k in ('m_o', 'm_on', 'm_b'): os.remove(os.path.join(d, k))
    if r.returncode == 0: open(os.path.join(d, 'm'), 'w', encoding='utf-8', newline='').write(r.stdout)
    if g is not None: open(os.path.join(d, 'g'), 'w', encoding='utf-8', newline='').write(g)
    man.append({'id': len(man), 'name': name, 'path': path, 'truth': tk, 'git': 'ok' if g is not None else 'refused',
                'merge': 'clean' if r.returncode == 0 else 'conflict', 'oldEqNew': o == b})
    bump('case')
json.dump(man, open(os.path.join(OUT, 'manifest.json'), 'w'), indent=0)
print(stats)
