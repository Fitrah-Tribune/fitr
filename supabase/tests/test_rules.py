# Permission-rule tests for supabase/schema.sql.
# Needs a local Postgres on port 5499 with a database "fitr" that has
# tests/supabase-shim.sql (a stand-in for Supabase's auth and storage)
# and schema.sql loaded. Run: python3 supabase/tests/test_rules.py
# It empties fitr_records first, so never point it at the real database.
import subprocess, json, sys
DB = ['psql','-h','127.0.0.1','-p','5499','-U','postgres','-d','fitr','-At','-q','-v','ON_ERROR_STOP=1']
def raw(sql):
    r = subprocess.run(DB+['-c',sql],capture_output=True,text=True)
    return r.returncode, (r.stdout.strip() if r.returncode==0 else r.stderr.strip().split('\n')[0])
def q(who, sql):
    role = 'anon' if who is None else 'authenticated'
    claims = json.dumps({'email': who} if who else {})
    full = f"begin; set local role {role}; select set_config('request.jwt.claims', '{claims}', true); {sql}; commit;"
    r = subprocess.run(DB+['-c',full],capture_output=True,text=True)
    if r.returncode: return False, r.stderr.strip().split('\n')[0].replace('ERROR:  ','')
    lines = r.stdout.strip().split('\n')[1:]  # drop set_config output
    return True, '\n'.join(lines)
def save(who, coll, item):
    # Typing results carry the keys behind them (Dec 2026); the tests give a
    # person-like set unless a test says otherwise, and skip the one-result-
    # per-25-seconds limit, which is tested on its own.
    if coll == 'typing' and 'review' not in item:
        item = dict(item)
        keep = item.pop('_raw', False)
        if 'ks' not in item and not keep:
            try: r = float(item.get('raw', 0))
            except Exception: r = 0
            item['ks'] = {'n': round(r * 2.5 * 1.05), 'bad': 0, 'span': 29500, 'cv': 0.5, 'fast': 0}
        if not keep and who: raw(f"update public.fitr_records set data = data - 'lastAt' where coll='typing' and owner='{who}'")
    return q(who, f"select public.fitr_save('{coll}', $j${json.dumps(item)}$j$::jsonb)")
def lst(who, coll):
    ok, out = q(who, f"select coalesce(json_agg(x), '[]') from public.fitr_list('{coll}') x")
    return json.loads(out) if ok else out
def rm(who, coll, id): return q(who, f"select public.fitr_remove('{coll}', '{id}')")
fails = 0
def check(name, cond, detail=''):
    global fails
    print(('PASS ' if cond else 'FAIL ') + name + ('' if cond else f'  -> {detail}'))
    if not cond: fails += 1

raw("truncate public.fitr_records")
# Seed allowlist + tribunees as the database owner (like the seed file does).
raw("""insert into public.fitr_records(coll,id,owner,data) values
 ('allowlist','al-ammar','ammar@fiwa.sch.id','{"admin":true}'),
 ('allowlist','al-khal','khal@fiwa.sch.id','{"admin":false}'),
 ('allowlist','al-cae','cae@fiwa.sch.id','{"supervisor":true,"title":"CAE","name":"Ustadz CAE","review":"cae"}'),
 ('allowlist','al-adv','adv@fiwa.sch.id','{"supervisor":true,"title":"Advisor","name":"Ustadz Advisor","review":"advisor"}'),
 ('allowlist','al-ed','ed@fiwa.sch.id','{"admin":false,"editor":true}'),
 ('tribunees','tri-khal','khal@fiwa.sch.id','{"name":"Khalifah","role":"Layout","grade":"G9","bio":""}'),
 ('tribunees','tri-ammar','ammar@fiwa.sch.id','{"name":"Ammar","role":"Founder","grade":"G9"}')""")
# Most rules are tested with the site open to everyone at any hour;
# the alpha gate and opening hours are tested at the end.
raw("""insert into public.fitr_records(coll,id,owner,data) values ('settings','site',null,'{"gate":"open","hours":false}')""")
GUEST=None; PUB='sam@gmail.com'; FIWA='student@fiwa.sch.id'; KHAL='khal@fiwa.sch.id'; ADMIN='ammar@fiwa.sch.id'
FAKE='khal@fiwa.sch.id.evil.com'
CAE='cae@fiwa.sch.id'; ADV='adv@fiwa.sch.id'; ED='ed@fiwa.sch.id'
def act(who, rid, a, **kw): return save(who, 'reviews', {'id': rid, 'act': a, **kw})
def publish(writer, fields):
    # A story goes live through the three checks (Dec 2026).
    ok, out = save(writer, 'reviews', {'fields': fields})
    if not ok: return ok, out
    rid = json.loads(out)['id']
    for who in ([ED] if writer == ADMIN else [ADMIN], [CAE], [ADV]):
        ok, out = act(who[0], rid, 'approve')
        if not ok: return ok, out
    aid = json.loads(out)['articleId']
    return q(writer, f"select public.fitr_get('articles', '{aid}')")

# Role checks
for who,t,a in [(GUEST,'f','f'),(PUB,'f','f'),(FIWA,'f','f'),(KHAL,'t','f'),(ADMIN,'t','t'),(FAKE,'f','f')]:
    ok,out = q(who,"select public.fitr_is_tribunee()::text || ',' || public.fitr_is_admin()::text")
    check(f'roles for {who}', out==f"{'true' if t=='t' else 'false'},{'true' if a=='t' else 'false'}", out)

# Allowlist / emails
check('guest sees no allowlist', lst(GUEST,'allowlist')==[])
check('Khalifah sees only own allowlist row', [r['id'] for r in lst(KHAL,'allowlist')]==['al-khal'])
check('admin sees whole allowlist', len(lst(ADMIN,'allowlist'))==5)
check('Khalifah cannot add to allowlist', not save(KHAL,'allowlist',{'email':'x@fiwa.sch.id','admin':True})[0])
tg = lst(GUEST,'tribunees')
check('guest sees roster without emails', len(tg)==2 and all('email' not in t for t in tg), tg)
tk = {t['id']:t for t in lst(KHAL,'tribunees')}
check('Khalifah sees own email only', tk['tri-khal'].get('email')==KHAL and 'email' not in tk['tri-ammar'])
check('admin sees all roster emails', all('email' in t for t in lst(ADMIN,'tribunees')))
check('direct table read blocked for anon', not q(GUEST,'select count(*) from public.fitr_records')[0])
check('direct table read blocked for signed-in', not q(KHAL,'select count(*) from public.fitr_records')[0])
check('direct table write blocked', not q(ADMIN,"insert into public.fitr_records(coll,id,data) values('articles','x','{}')")[0])

# Profiles
me = tk['tri-khal']
ok,_ = save(KHAL,'tribunees',{**me,'bio':'<p>Hi</p>','photo':'https://x/p.jpg','photoAspect':0.8,'photoFit':'crop','showPhoto':True})
check('Tribunee edits own bio and photo', ok, _)
ok,_ = save(KHAL,'tribunees',{**me,'bio':'<p>Hi</p>','role':'Editor-in-Chief'})
check('Tribunee cannot change own role', not ok, _)
ok,_ = save(KHAL,'tribunees',{**tk['tri-ammar'],'bio':'hacked'})
check('Tribunee cannot edit someone else', not ok, _)
ok,_ = save(KHAL,'tribunees',{**me,'email':'other@fiwa.sch.id','bio':'<p>Hi</p>'})
khal_after = [t for t in lst(KHAL,'tribunees') if t['id']=='tri-khal']
check('Tribunee cannot move own profile to another email', khal_after and khal_after[0].get('email')==KHAL, (ok,_,khal_after))
ok,_ = save(ADMIN,'tribunees',{**tk['tri-ammar'],'role':'Founder · Editor-in-Chief','email':ADMIN})
check('admin edits any profile', ok, _)
check('public user cannot add Tribunee', not save(PUB,'tribunees',{'name':'X'})[0])
ok,out = save(ADMIN,'tribunees',{'name':'New Person','email':'New.Person@fiwa.sch.id'})
check('admin adds Tribunee (email lowercased)', ok and json.loads(out).get('email')=='new.person@fiwa.sch.id', out)
check('Khalifah cannot delete Tribunee', not rm(KHAL,'tribunees','tri-ammar')[0])

# Articles
check('guest cannot publish', not save(GUEST,'articles',{'title':'x'})[0])
check('public user cannot publish', not save(PUB,'articles',{'title':'x'})[0])
check('FIWA non-Tribunee cannot publish', not save(FIWA,'articles',{'title':'x'})[0])
check('Tribunee cannot publish straight to the site', not save(KHAL,'articles',{'title':'Story','section':'external'})[0])
check('admin cannot skip the checks either', not save(ADMIN,'articles',{'title':'Story','section':'external'})[0])
ok,out = publish(KHAL,{'title':'Story','section':'external','visibility':'public','authorEmail':'spoof@x.com'})
art = json.loads(out); check('Tribunee publishes, owner is the signed-in writer', ok and art.get('authorEmail')==KHAL, out)
ok,out = publish(KHAL,{'title':'Secret','section':'external','visibility':'fiwa'})
fid = json.loads(out)['id']
check('guest sees public article without writer email', [a for a in lst(GUEST,'articles') if a['id']==art['id'] and 'authorEmail' not in a]!=[])
check('guest cannot see FIWA-only article', fid not in [a['id'] for a in lst(GUEST,'articles')])
check('public user cannot see FIWA-only article', fid not in [a['id'] for a in lst(PUB,'articles')])
check('FIWA user sees FIWA-only article', fid in [a['id'] for a in lst(FIWA,'articles')])
# Internal News is always FIWA-only, even when an editor asks for Public.
ok,out = publish(KHAL,{'title':'Inside FIWA','section':'internal','visibility':'public'})
inner = json.loads(out)
check('Internal News is saved as FIWA-only', ok and inner.get('visibility')=='fiwa', out)
check('guest cannot see Internal News', inner['id'] not in [a['id'] for a in lst(GUEST,'articles')])
check('Gmail reader cannot see Internal News', inner['id'] not in [a['id'] for a in lst(PUB,'articles')])
check('guest cannot open Internal News by id', q(GUEST, f"select coalesce(public.fitr_get('articles', '{inner['id']}')::text, 'null')")[1]=='null')
check('FIWA reader sees Internal News', inner['id'] in [a['id'] for a in lst(FIWA,'articles')])
ok,out = publish(ADMIN,{'title':'No section','visibility':'public'})
check('a story with no section is FIWA-only', ok and json.loads(out)['id'] not in [a['id'] for a in lst(GUEST,'articles')], out)
ok,out = save(ADMIN,'articles',{**{k:v for k,v in art.items() if k!='authorEmail'},'title':'Story (edited)'})
check('editing keeps original writer', ok and [a for a in lst(KHAL,'articles') if a['id']==art['id']][0].get('authorEmail')==KHAL, out)
check('a non-Editor Tribunee cannot change a published story', not save(KHAL,'articles',{**{k:v for k,v in art.items() if k!='authorEmail'},'title':'Sneaky'})[0])
check('an Editor fixes a published story', save(ED,'articles',{**{k:v for k,v in art.items() if k!='authorEmail'},'title':'Story (fixed)'})[0])

# The three checks: Editors, CAE, Advisor (Ammar, Dec 2026)
ok,out = save(KHAL,'reviews',{'fields':{'title':'Checked story','section':'external','visibility':'public','body':'<p>x</p>'},'stage':'published','log':[]})
rv = json.loads(out) if ok else {}
check('a story sent in starts with the Editors', ok and rv.get('stage')=='editors' and len(rv.get('log',[]))==1, out)
rid = rv.get('id')
check('guest cannot see stories being checked', lst(GUEST,'reviews')==[])
check('FIWA student cannot see stories being checked', lst(FIWA,'reviews')==[])
check('supervisor sees stories being checked', rid in [r['id'] for r in lst(CAE,'reviews')])
check('writer cannot approve their own story', not act(KHAL,rid,'approve')[0])
check('CAE cannot skip the Editors', not act(CAE,rid,'approve')[0])
check('Advisor cannot skip the Editors', not act(ADV,rid,'approve')[0])
check('FIWA student cannot approve', not act(FIWA,rid,'approve')[0])
check('sending back needs a note', not act(ED,rid,'return')[0])
ok,out = act(ED,rid,'return',note='Fix the date')
check('Editor sends it back', ok and json.loads(out)['stage']=='returned', out)
check('nobody approves while the writer fixes it', not act(ADMIN,rid,'approve')[0])
check('another Tribunee cannot fix it', not act(ADMIN,rid,'edit',fields={'title':'x'})[0])
ok,out = act(KHAL,rid,'send',fields={'title':'Checked story','section':'external','visibility':'public','body':'<p>fixed</p>'})
check('writer sends it in again, back to the Editors', ok and json.loads(out)['stage']=='editors', out)
ok,out = act(ED,rid,'approve')
check('an Editor (not admin) approves', ok and json.loads(out)['stage']=='cae', out)
check('Editor cannot approve the CAE check', not act(ED,rid,'approve')[0])
check('writer cannot change it during the CAE check', not act(KHAL,rid,'edit',fields={'title':'x'})[0])
ok,out = act(CAE,rid,'edit',fields={'title':'Checked story','section':'external','visibility':'public','body':'<p>fixed by CAE</p>'})
check('the CAE fixes the text', ok and 'CAE' in json.loads(out)['fields']['body'], out)
check('stage cannot be set by the browser', act(CAE,rid,'edit',stage='published')[0] and json.loads(q(KHAL,f"select public.fitr_get('reviews','{rid}')")[1])['stage']=='cae')
ok,out = act(CAE,rid,'approve')
check('CAE approves, on to the Advisor', ok and json.loads(out)['stage']=='advisor', out)
check('CAE cannot also pass the Advisor check', not act(CAE,rid,'approve')[0])
ok,out = act(ADV,rid,'approve')
rv = json.loads(out) if ok else {}
check('Advisor approves and the story goes live', ok and rv.get('stage')=='published' and rv.get('articleId'), out)
live = [a for a in lst(GUEST,'articles') if a['id']==rv.get('articleId')]
check('the live story has the fixed text, public', live and 'CAE' in live[0].get('body',''), live)
check('the live story belongs to the writer', [a for a in lst(KHAL,'articles') if a['id']==rv.get('articleId')][0].get('authorEmail')==KHAL)
check('a live story cannot be approved again', not act(ADV,rid,'approve')[0])
check('log has every step', len(rv.get('log',[]))==6, rv.get('log'))
# Changes to a published story go through the checks too.
ok,out = save(KHAL,'reviews',{'articleId':art['id'],'fields':{**{k:v for k,v in art.items() if k not in ('id','authorEmail','createdAt','updatedAt')},'title':'Story v2'}})
rid2 = json.loads(out)['id'] if ok else None
check('writer sends changes to a live story', ok, out)
for who in (ED, CAE, ADV): act(who, rid2, 'approve')
check('approved changes replace the live story', [a for a in lst(KHAL,'articles') if a['id']==art['id']][0]['title']=='Story v2')
ok,out = save(KHAL,'reviews',{'fields':{'title':'Taken back','section':'internal'}})
rid3 = json.loads(out)['id']
check('another Tribunee cannot take back a story', not rm(ED,'reviews',rid3)[0])
check('writer takes back a story', rm(KHAL,'reviews',rid3)[0])
check('checking a story that does not exist fails', not act(ED,'rev-nope','approve')[0])

check('a Tribunee cannot delete a live story', not rm(KHAL,'articles',art['id'])[0])
# Five stories in the checks at once, at most (security review, Dec 2026).
for i in range(6): last = save(KHAL,'reviews',{'fields':{'title':f'Flood {i}','section':'internal'}})
check('a writer has at most five stories in the checks', not last[0] and 'five' in last[1], last)
raw("delete from public.fitr_records where coll='reviews' and data #>> '{fields,title}' like 'Flood%'")
# Upload limits per person per day.
U1='11111111-1111-1111-1111-111111111111'
def upq(name):
    ok, out = q(None, "select 1")  # warm
    r = raw(f"""begin; set local role authenticated; select set_config('request.jwt.claims', '{{"email":"khal@fiwa.sch.id","sub":"{U1}"}}', true); select public.fitr_upload_ok('{name}'); commit;""")
    return r[1].split('\n')[-1] == 't'
check('an upload is allowed', upq('media'))
raw(f"insert into storage.objects(bucket_id,name,owner) select 'video','articles/v'||g||'.mp4','{U1}' from generate_series(1,5) g")
check('a sixth video in a day is refused', not upq('video'))
check('pictures still go up after five videos', upq('media'))
raw(f"insert into storage.objects(bucket_id,name,owner) select 'media','articles/p'||g||'.png','{U1}' from generate_series(1,60) g")
check('the 61st picture in a day is refused', not upq('media'))
raw("delete from storage.objects")
# Private pictures and videos (Dec 2026): who may open /m/<bucket>/<file>.
def readable(who, b, n): return q(who, f"select public.fitr_media_readable('{b}','{n}')")[1] == 't'
raw("""insert into public.fitr_records(coll,id,owner,data) values
 ('articles','art-pubpic',null,'{"title":"P","section":"external","visibility":"public","coverImage":"/m/media/articles/pub.jpg"}'),
 ('articles','art-inpic',null,'{"title":"I","section":"internal","visibility":"fiwa","body":"<img src=\\"/m/media/articles/in.jpg\\">"}')""")
check('guest opens a picture in a public story', readable(GUEST,'media','articles/pub.jpg'))
check('guest cannot open a picture in an Internal story', not readable(GUEST,'media','articles/in.jpg'))
check('Gmail reader cannot open an Internal picture', not readable(PUB,'media','articles/in.jpg'))
check('FIWA reader opens an Internal picture', readable(FIWA,'media','articles/in.jpg'))
check('guest cannot open a picture used nowhere public', not readable(GUEST,'media','threads/x.jpg'))
check('guest cannot open a video by name trick', not readable(GUEST,'video','articles/pub.jpg'))
raw("delete from public.fitr_records where id in ('art-pubpic','art-inpic')")
check('a forum post over 2,000 characters is refused', not save(KHAL,'threads',{'body':'<p>'+'a'*2001+'</p>','category':'general'})[0])
check('a 2,000-character post with formatting is fine', save(KHAL,'threads',{'body':'<p><b>'+'a'*1990+'</b> &amp; ok</p>','category':'general'})[0])
raw("delete from public.fitr_records where coll='threads'")
check('timestamps are milliseconds', isinstance(art['createdAt'],int) and art['createdAt']>1.7e12)

# Featured / categories
check('Tribunee sets front page', save(KHAL,'featured',{'articleId':art['id'],'order':0})[0])
check('Tribunee features an Internal story', save(KHAL,'featured',{'articleId':inner['id'],'order':1})[0])
check('guest sees only the public front-page pick', [f['articleId'] for f in lst(GUEST,'featured')]==[art['id']], lst(GUEST,'featured'))
check('FIWA reader sees both front-page picks', len(lst(FIWA,'featured'))==2)
check('public user cannot set front page', not save(PUB,'featured',{'articleId':art['id'],'order':0})[0])
check('public user cannot add category', not save(PUB,'newsTabs',{'label':'X','section':'internal'})[0])

# Editions / corrections
check('Tribunee cannot add edition', not save(KHAL,'editions',{'number':6})[0])
check('admin adds edition', save(ADMIN,'editions',{'number':6,'title':'Ed 6'})[0])
ok,out = save(KHAL,'corrections',{'articleId':art['id'],'note':'Fixed a name'})
check('Tribunee logs a correction when editing', ok, out)
cid = json.loads(out)['id']
check('Tribunee cannot edit the corrections log', not save(KHAL,'corrections',{'id':cid,'note':'changed'})[0])
check('Tribunee cannot delete a correction', not rm(KHAL,'corrections',cid)[0])
check('admin edits correction', save(ADMIN,'corrections',{'id':cid,'articleId':art['id'],'note':'Fixed a name.'})[0])
check('guest reads corrections log', len(lst(GUEST,'corrections'))==1)
ok,out = save(KHAL,'corrections',{'articleId':inner['id'],'note':'Fixed a date'})
check('correction to Internal News is logged', ok, out)
check('guest cannot see a correction to Internal News', len(lst(GUEST,'corrections'))==1)
check('correction with no story is FIWA-only', save(ADMIN,'corrections',{'edition':5,'note':'Page 3 typo'})[0] and len(lst(PUB,'corrections'))==1)
check('FIWA reader sees the whole log', len(lst(FIWA,'corrections'))==3)
check('guest cannot see editions', lst(GUEST,'editions')==[])
check('Gmail reader cannot see editions', lst(PUB,'editions')==[])
check('FIWA reader sees editions', len(lst(FIWA,'editions'))==1)

# Forum
check('public user cannot post', not save(PUB,'threads',{'body':'hi','category':'general'})[0])
check('FIWA non-Tribunee cannot post', not save(FIWA,'threads',{'body':'hi','category':'general'})[0])
ok,out = save(KHAL,'threads',{'body':'hi','category':'general'}); post=json.loads(out)
check('Tribunee posts general', ok, out)
check('Tribunee cannot post announcement', not save(KHAL,'threads',{'body':'hi','category':'announcement'})[0])
check('Tribunee cannot post pre-pinned', not save(KHAL,'threads',{'body':'hi','category':'general','pinned':True})[0])
ok,out = save(ADMIN,'threads',{'body':'News','category':'announcement'}); ann=json.loads(out)
check('admin posts announcement', ok, out)
check('Tribunee cannot pin', not save(KHAL,'threads',{**post,'pinned':True})[0])
check('admin pins', save(ADMIN,'threads',{**ann,'pinned':True})[0])
check('guest sees no forum posts, announcements included', lst(GUEST,'threads')==[], lst(GUEST,'threads'))
check('Gmail reader sees no forum posts', lst(PUB,'threads')==[])
check('guest cannot open an announcement by id', q(GUEST, f"select coalesce(public.fitr_get('threads', '{ann['id']}')::text, 'null')")[1]=='null')
check('FIWA reader sees the feed without emails', all('authorEmail' not in p for p in lst(FIWA,'threads')))
check('FIWA non-Tribunee sees the whole feed', sorted(p['category'] for p in lst(FIWA,'threads'))==['announcement','general'])
check('guest cannot open a general post by id', q(GUEST, f"select coalesce(public.fitr_get('threads', '{post['id']}')::text, 'null')")[1]=='null')
check('Tribunee cannot delete admin post', not rm(KHAL,'threads',ann['id'])[0])
check('Tribunee deletes own post', rm(KHAL,'threads',post['id'])[0])
ok,out = save(KHAL,'threads',{'body':'again','category':'general'}); post2=json.loads(out)
check('admin deletes anyone\'s post', rm(ADMIN,'threads',post2['id'])[0])
check('comments collection rejected', not save(KHAL,'comments',{'body':'x'})[0])

# Feedback notes
check('guest cannot send a note', not save(GUEST,'cases',{'ref':'FTR-AAAA'})[0])
ok,out = save(PUB,'cases',{'ref':'FTR-AAAA','kind':'mistake','showName':False,'status':'answered','submitterName':'Sam Reader','submitterEmail':PUB})
case=json.loads(out)
check('public user sends note; forced to Received', ok and case['status']=='received', out)
check('sender sees own email on note', case.get('submitterEmail')==PUB)
ok,out = save(PUB,'casemsgs',{'caseId':case['id'],'body':'The date is wrong','side':'reader','author':'Sam Reader','authorEmail':PUB})
check('sender adds first message', ok, out)
ok,out = save('someone@else.com','cases',{'ref':'FTR-BBBB','kind':'tip','showName':True,'submitterName':'Shown Person'})
case2=json.loads(out)
save('someone@else.com','casemsgs',{'caseId':case2['id'],'body':'tip','side':'reader','author':'Shown Person'})
check('other public user cannot see Sam\'s note', case['id'] not in [c['id'] for c in lst('someone@else.com','cases')])
check('other public user cannot see Sam\'s messages', lst('someone@else.com','casemsgs') and all(m['caseId']!=case['id'] for m in lst('someone@else.com','casemsgs')))
check('guest sees no notes', lst(GUEST,'cases')==[] and lst(GUEST,'casemsgs')==[])
check('FIWA non-Tribunee sees no inbox', [c['id'] for c in lst(FIWA,'cases')]==[])
inbox = {c['id']:c for c in lst(KHAL,'cases')}
check('Tribunee reads inbox', set(inbox)=={case['id'],case2['id']})
check('no anonymous notes: editors see the name, from the account (no email)', inbox[case['id']].get('submitterName')=='sam' and 'submitterEmail' not in inbox[case['id']] and 'showName' not in inbox[case['id']], inbox[case['id']])
check('the browser cannot choose the sender\'s name', inbox[case2['id']].get('submitterName')=='someone')
m = [m for m in lst(KHAL,'casemsgs') if m['caseId']==case['id']]
check('reader message carries the sender\'s account name, no email', m and m[0].get('author')=='sam' and 'authorEmail' not in m[0], m)
check('Tribunee cannot reply', not save(KHAL,'casemsgs',{'caseId':case['id'],'body':'x','side':'tribune','author':'Khalifah'})[0])
check('Tribunee cannot set status', not save(KHAL,'cases',{**inbox[case['id']],'status':'corrected'})[0])
check('sender cannot set status', not (save(PUB,'cases',{**case,'status':'corrected'})[0] and [c for c in lst(PUB,'cases')][0]['status']=='corrected'))
check('sender cannot reply as editors', not save(PUB,'casemsgs',{'caseId':case['id'],'body':'x','side':'tribune'})[0])
ok,out = save(ADMIN,'casemsgs',{'caseId':case['id'],'body':'Thanks, checking','side':'tribune','author':'Ammar'})
check('admin replies', ok, out)
rm_ = [m for m in lst(PUB,'casemsgs') if m['side']=='tribune']
check('reader sees reply without admin name', rm_ and 'author' not in rm_[0] and 'authorEmail' not in rm_[0], rm_)
tm = [m for m in lst(KHAL,'casemsgs') if m['side']=='tribune']
check('team sees which admin replied', tm and tm[0].get('author')=='Ammar', tm)
c_admin = [c for c in lst(ADMIN,'cases') if c['id']==case['id']][0]
ok,out = save(ADMIN,'cases',{**c_admin,'status':'corrected','closedAt':1,'closedBy':'Ammar','showName':True})
check('admin closes note', ok and json.loads(out)['status']=='corrected', out)
check('admin cannot change who sent the note', json.loads(out).get('submitterName')=='sam', out)
check('closed: sender cannot add', not save(PUB,'casemsgs',{'caseId':case['id'],'body':'more','side':'reader'})[0])
check('closed: admin cannot reply', not save(ADMIN,'casemsgs',{'caseId':case['id'],'body':'more','side':'tribune'})[0])
c_admin = [c for c in lst(ADMIN,'cases') if c['id']==case['id']][0]
check('closed: admin cannot change final status', not save(ADMIN,'cases',{**c_admin,'status':'checked'})[0])
check('Tribunee cannot reopen', not save(KHAL,'cases',{**c_admin,'status':'progress'})[0])
ok,out = save(ADMIN,'cases',{**c_admin,'status':'progress','closedAt':None,'closedBy':None})
check('admin reopens', ok and json.loads(out)['status']=='progress', out)
check('reopened: sender can add again', save(PUB,'casemsgs',{'caseId':case['id'],'body':'more','side':'reader'})[0])
check('nobody deletes notes', not rm(ADMIN,'cases',case['id'])[0] and not rm(ADMIN,'casemsgs',m[0]['id'])[0])
check('messages cannot be edited', not save(ADMIN,'casemsgs',{**m[0],'body':'rewritten'})[0])

# Drafts
ok,out = save(KHAL,'drafts',{'id':'draft-khal-new','fields':{'title':'wip'},'email':KHAL})
check('Tribunee saves a draft', ok, out)
check('others cannot see the draft', lst(ADMIN,'drafts')==[] and lst(GUEST,'drafts')==[])
check('others cannot overwrite the draft', not save(ADMIN,'drafts',{'id':'draft-khal-new','fields':{}})[0])
check('others cannot delete the draft', not rm(ADMIN,'drafts','draft-khal-new')[0])
check('public user cannot save drafts', not save(PUB,'drafts',{'fields':{}})[0])
check('owner deletes draft', rm(KHAL,'drafts','draft-khal-new')[0])

# Student Challenge typing scores
check('guest cannot save a score', not save(GUEST,'typing',{'wpm':50,'acc':95,'raw':55})[0])
check('public user cannot save a score', not save(PUB,'typing',{'wpm':50,'acc':95,'raw':55})[0])
ok,out = save(FIWA,'typing',{'id':'typ-mine','wpm':61.4,'acc':94.3,'raw':66,'name':'Ammar','email':ADMIN})
rec = json.loads(out) if ok else {}
check('FIWA student saves a score', ok and rec.get('wpm')==61, out)
check('score id comes from the account, not the browser', rec.get('id','').startswith('typ-') and rec.get('id')!='typ-mine', rec)
check('name comes from the account, not the browser', rec.get('name')=='student', rec)
check('owner sees own email on the score', rec.get('email')==FIWA, rec)
ok,out = save(FIWA,'typing',{'wpm':40,'acc':99,'raw':41})
check('a slower result keeps the best', ok and json.loads(out).get('wpm')==61, out)
ok,out = save(FIWA,'typing',{'wpm':70,'acc':96,'raw':72})
check('a faster result replaces the best', ok and json.loads(out).get('wpm')==70, out)
check('still one row per person', len(lst(FIWA,'typing'))==1)
check('impossible score refused', not save(FIWA,'typing',{'wpm':400,'acc':100,'raw':400})[0])
check('raw below wpm refused', not save(FIWA,'typing',{'wpm':120,'acc':100,'raw':20})[0])
check('non-number score refused', not save(FIWA,'typing',{'wpm':'fast','acc':100,'raw':20})[0])
ok,out = save(KHAL,'typing',{'wpm':55,'acc':90,'raw':60})
check('Tribunee score uses roster name', ok and json.loads(out).get('name')=='Khalifah', out)
check('guest cannot see the leaderboard', lst(GUEST,'typing')==[])
check('public user cannot see the leaderboard', lst(PUB,'typing')==[])
board = lst(KHAL,'typing')
check('FIWA sees the whole leaderboard', len(board)==2, board)
check('others\' emails hidden on the board', [r.get('email') for r in board if r.get('name')=='student']==[None], board)
check('admin sees emails on the board', all('email' in r for r in lst(ADMIN,'typing')))
sid = rec.get('id')
check('student cannot remove a score', not rm(FIWA,'typing',sid)[0])
check('Tribunee cannot remove a score', not rm(KHAL,'typing',sid)[0])
check('student score not marked Tribunee', all(r['tribunee'] is False for r in board if r['name']!='Khalifah'), board)
check('Tribunee score marked Tribunee, from the allowlist', [r['tribunee'] for r in board if r['name']=='Khalifah']==[True], board)
check('browser cannot mark itself a Tribunee', save(FIWA,'typing',{'wpm':90,'acc':99,'raw':95,'tribunee':True})[0] and [r['tribunee'] for r in lst(KHAL,'typing') if r['name']!='Khalifah']==[False])
check('admin removes a score', rm(ADMIN,'typing',sid)[0] and len(lst(ADMIN,'typing'))==1)

# Fast scores wait for an admin's check (Ammar, Dec 2026)
FAST='fast@fiwa.sch.id'
def mine_of(who, owner_name):
    return [r for r in lst(who,'typing') if r.get('name')==owner_name]
ok,out = save(FAST,'typing',{'wpm':80,'acc':97,'raw':84}); fid = json.loads(out)['id'] if ok else ''
ok,out = save(FAST,'typing',{'wpm':250,'acc':100,'raw':250}); r = json.loads(out) if ok else {}
check('fast score saved as waiting, best kept', ok and r.get('wpm')==80 and (r.get('pending') or {}).get('wpm')==250, out)
check('others see only the checked best', [(x.get('wpm'), 'pending' in x) for x in mine_of(KHAL,'fast')]==[(80, False)], mine_of(KHAL,'fast'))
check('admin sees the waiting score', [(x.get('pending') or {}).get('wpm') for x in mine_of(ADMIN,'fast')]==[250])
ok,out = save(FAST,'typing',{'wpm':200,'acc':99,'raw':201})
check('a slower fast score keeps the waiting one', ok and json.loads(out)['pending']['wpm']==250, out)
ok,out = save(FAST,'typing',{'wpm':100,'acc':98,'raw':102})
check('a normal best still saves while one waits', ok and json.loads(out)['wpm']==100 and json.loads(out)['pending']['wpm']==250, out)
check('student cannot approve a score', not save(FIWA,'typing',{'id':fid,'review':'approve'})[0])
check('owner cannot approve own score', not save(FAST,'typing',{'id':fid,'review':'approve'})[0])
check('Tribunee cannot approve a score', not save(KHAL,'typing',{'id':fid,'review':'approve'})[0])
ok,out = save(ADMIN,'typing',{'id':fid,'review':'reject'})
check('admin turns down a fast score, best stays', ok and json.loads(out).get('wpm')==100 and 'pending' not in json.loads(out), out)
check('turning down keeps the owner', [x.get('email') for x in lst(FAST,'typing') if x.get('name')=='fast']==[FAST])
save(FAST,'typing',{'wpm':180,'acc':99,'raw':182})
ok,out = save(ADMIN,'typing',{'id':fid,'review':'approve'})
check('admin approves a fast score', ok and json.loads(out).get('wpm')==180 and json.loads(out).get('verified') is True, out)
check('approved score on the board for everyone', [x.get('wpm') for x in mine_of(KHAL,'fast')]==[180])
check('nothing left to check', not save(ADMIN,'typing',{'id':fid,'review':'approve'})[0])
check('browser cannot mark its own score checked', save(FIWA,'typing',{'wpm':170,'acc':99,'raw':171,'verified':True})[0]
      and mine_of(KHAL,'student')==[])
ok,out = save('new@fiwa.sch.id','typing',{'wpm':240,'acc':100,'raw':240})
check('a first score that waits is hidden from others', ok and mine_of(KHAL,'new')==[], mine_of(KHAL,'new'))
# Scores over 150 saved before the check (no "verified") count as waiting.
raw("""insert into public.fitr_records(coll,id,owner,data) values
 ('typing','typ-' || substr(md5('old@fiwa.sch.id'), 1, 16),'old@fiwa.sch.id','{"name":"old","wpm":250,"acc":100,"raw":250,"seconds":30}')""")
check('old unchecked 250 hidden from the board', mine_of(KHAL,'old')==[])
check('old unchecked 250 waits for admins', [(x.get('wpm'), (x.get('pending') or {}).get('wpm')) for x in mine_of(ADMIN,'old')]==[(None, 250)])
ok,out = save('old@fiwa.sch.id','typing',{'wpm':60,'acc':95,'raw':63})
check('a real score replaces an old unchecked 250', ok and json.loads(out).get('wpm')==60, out)
ok,out = save(ADMIN,'typing',{'id':[x['id'] for x in mine_of(ADMIN,'old')][0],'review':'reject'})
check('turning down the old 250 keeps the real score', ok and json.loads(out).get('wpm')==60 and 'pending' not in json.loads(out), out)

# Supervisors (Nov 2026): the Mudir, the CAE, the advisor
SUP='demo.mudir@fiwa.sch.id'
raw("""insert into public.fitr_records(coll,id,owner,data) values
 ('allowlist','al-sup','demo.mudir@fiwa.sch.id','{"supervisor":true,"admin":true,"title":"Mudir","name":"Ustadz Zul"}')""")
ok,out = q(SUP,"select public.fitr_is_tribunee()::text || ',' || public.fitr_is_admin()::text || ',' || public.fitr_is_supervisor()::text || ',' || public.fitr_title()")
check('supervisor is neither Tribunee nor admin, even with admin set', out=='false,false,true,Mudir', out)
ok,out = q(KHAL,"select public.fitr_is_supervisor()::text || ',' || public.fitr_title()")
check('a Tribunee is not a supervisor', out=='false,', out)
ok,out = q(ADMIN,"select public.fitr_title()")
check('an admin\'s title is Admin', out=='Admin', out)
check('supervisor cannot publish', not save(SUP,'articles',{'title':'x','section':'external'})[0])
check('supervisor cannot post to the forum', not save(SUP,'threads',{'body':'x','category':'general'})[0])
check('supervisor cannot change the allowlist', not save(SUP,'allowlist',{'email':'x@fiwa.sch.id','admin':True})[0])
raw("""insert into public.fitr_records(coll,id,owner,data) values
 ('cases','case-sup','sam@gmail.com','{"kind":"tip","status":"received","showName":false}'),
 ('casemsgs','cm-sup','sam@gmail.com','{"caseId":"case-sup","side":"reader","body":"a tip"}')""")
check('supervisor reads the editors\' inbox', any(c['id']=='case-sup' for c in lst(SUP,'cases')) and any(m['id']=='cm-sup' for m in lst(SUP,'casemsgs')))
check('supervisor cannot reply to notes', not save(SUP,'casemsgs',{'caseId':'case-sup','side':'tribune','body':'hi'})[0])
check('supervisor does not see the sender\'s email', all('submitterEmail' not in c for c in lst(SUP,'cases') if c['id']=='case-sup'))

# Newsroom chat
check('guest cannot write in the chat', not save(GUEST,'chat',{'body':'hi'})[0])
check('public user cannot write in the chat', not save(PUB,'chat',{'body':'hi'})[0])
check('FIWA non-Tribunee cannot write in the chat', not save(FIWA,'chat',{'body':'hi'})[0])
ok,out = save(KHAL,'chat',{'body':'Layout is done','author':'Fake Name','title':'Mudir','supervisor':True})
m1 = json.loads(out) if ok else {}
check('Tribunee writes in the chat', ok, out)
check('chat name and role come from the account', m1.get('author')=='Khalifah' and m1.get('title')=='' and m1.get('supervisor') is False, m1)
ok,out = save(SUP,'chat',{'body':'Please keep it polite.'})
m2 = json.loads(out) if ok else {}
check('supervisor writes in the chat with their title', ok and m2.get('title')=='Mudir' and m2.get('author')=='Ustadz Zul', out)
check('empty message refused', not save(KHAL,'chat',{'body':'   '})[0])
check('overlong message refused', not save(KHAL,'chat',{'body':'x'*1001})[0])
check('guest cannot read the chat', lst(GUEST,'chat')==[])
check('public user cannot read the chat', lst(PUB,'chat')==[])
check('FIWA non-Tribunee cannot read the chat', lst(FIWA,'chat')==[])
check('Tribunee reads the chat', len(lst(KHAL,'chat'))==2)
check('supervisor reads the chat', len(lst(SUP,'chat'))==2)
check('other people\'s emails hidden in the chat', all('authorEmail' not in m for m in lst(KHAL,'chat') if m['id']!=m1.get('id')))
check('messages cannot be edited', not save(KHAL,'chat',{**m1,'body':'changed'})[0])
check('Tribunee cannot remove someone else\'s message', not save(KHAL,'chat',{**m2,'removed':True})[0])
check('nobody hard-deletes a chat message', not rm(ADMIN,'chat',m1['id'])[0] and not rm(SUP,'chat',m1['id'])[0])
ok,out = save(SUP,'chat',{**m1,'removed':True})
check('supervisor removes a message', ok and json.loads(out).get('removed') is True and json.loads(out).get('removedTitle')=='Mudir', out)
k = [m for m in lst(KHAL,'chat') if m['id']==m1['id']][0]
check('Tribunees see only that it was removed', k.get('removed') is True and 'body' not in k, k)
sv = [m for m in lst(SUP,'chat') if m['id']==m1['id']][0]
check('supervisor still sees what it said', sv.get('body')=='Layout is done', sv)
ad = [m for m in lst(ADMIN,'chat') if m['id']==m1['id']][0]
check('admin still sees what it said', ad.get('body')=='Layout is done', ad)
ok,out = save(KHAL,'chat',{'body':'oops'}); m3 = json.loads(out)
check('Tribunee removes own message', save(KHAL,'chat',{**m3,'removed':True})[0])

# Change log
check('Tribunee cannot write the change log', not save(KHAL,'changes',{'title':'x','audience':'everyone'})[0])
check('supervisor cannot write the change log', not save(SUP,'changes',{'title':'x','audience':'everyone'})[0])
check('unknown audience refused', not save(ADMIN,'changes',{'title':'x','audience':'secret'})[0])
for aud in ['everyone','fiwa','tribunees','staff']:
    ok,out = save(ADMIN,'changes',{'id':'chg-'+aud,'title':aud,'audience':aud})
    check(f'admin writes a "{aud}" entry', ok, out)
seen = lambda who: sorted(c['audience'] for c in lst(who,'changes'))
check('guest sees everyone entries', seen(GUEST)==['everyone'], seen(GUEST))
check('public user sees everyone entries', seen(PUB)==['everyone'], seen(PUB))
check('FIWA sees everyone + fiwa', seen(FIWA)==['everyone','fiwa'], seen(FIWA))
check('Tribunee sees up to tribunees', seen(KHAL)==['everyone','fiwa','tribunees'], seen(KHAL))
check('supervisor sees every entry', seen(SUP)==['everyone','fiwa','staff','tribunees'], seen(SUP))
check('admin sees every entry', seen(ADMIN)==['everyone','fiwa','staff','tribunees'], seen(ADMIN))
check('Tribunee cannot delete an entry', not rm(KHAL,'changes','chg-fiwa')[0])
check('admin deletes an entry', rm(ADMIN,'changes','chg-fiwa')[0])

# Feedback spam (Dec 2026): a 4th note or addition within a minute blocks
# the sender from Feedback & Corrections for a day.
SPAM='spammer@fiwa.sch.id'
def note(who):
    ok,out = save(who,'cases',{'kind':'tip','status':'received'})
    if not ok: return False, out
    c = json.loads(out)
    if c.get('blocked'): return False, 'blocked'
    return save(who,'casemsgs',{'caseId':c['id'],'body':'hi','side':'reader'})
check('three notes in a minute are fine', all(note(SPAM)[0] for _ in range(3)))
ok,out = note(SPAM)
check('a fourth note in a minute is refused', not ok and out=='blocked', out)
ok,out = note(SPAM)
check('then the sender is blocked for a day', not ok and 'too many notes' in out, out)
ok,out = q(SPAM,"select (public.fitr_access() ->> 'notesBlockedUntil')::bigint > (extract(epoch from now() + interval '23 hours') * 1000)::bigint")
check('the block lasts a day', ok and out=='t', out)
check('a blocked sender cannot add to an open note', not save(SPAM,'casemsgs',{'caseId':[c for c in lst(SPAM,'cases')][0]['id'],'body':'x','side':'reader'})[0])
check('other people can still send notes', note(FIWA)[0])
check('admins are not limited', all(save(ADMIN,'cases',{'kind':'tip'})[0] for _ in range(5)))
check('a sender cannot lift their own block', not rm(SPAM,'blocks','blk-x')[0] or len([b for b in lst(ADMIN,'blocks')])==1)
blk = [b for b in lst(ADMIN,'blocks')]
check('admins see who is blocked', len(blk)==1 and blk[0].get('email')==SPAM, blk)
check('a student cannot see the blocks', lst(FIWA,'blocks')==[] )
check('admin lifts a block', rm(ADMIN,'blocks',blk[0]['id'])[0] and q(SPAM,"select public.fitr_access() ->> 'notesBlockedUntil'")[1]=='')

# Security round 3: made-up ids and notes without messages still count.
SP2='spammer2@fiwa.sch.id'
def idnote(who, i):
    ok,out = save(who,'cases',{'id':f'case-mine-{i}','kind':'tip'})
    if not ok: return False, out
    return (False,'blocked') if json.loads(out).get('blocked') else (True, out)
res = [idnote(SP2, i) for i in range(5)]
check('notes with made-up ids still hit the limit', [r[0] for r in res]==[True,True,True,False,False], res)
ok,out = res[0]
check('a new note never keeps a made-up id', ok and json.loads(out)['id']!='case-mine-0', out)
check('an edition must be a number', not save(KHAL,'drafts',{'id':'draft-khal-ed','fields':{},'edition':'"><img src=x onerror=alert(1)>'})[0])
check('a numeric edition is fine', save(ADMIN,'corrections',{'edition':6,'note':'x'})[0])

# Security round 1 (Dec 2026)
check('an id that could break out into script is refused', not save(KHAL,'drafts',{'id':"x');alert(1)//",'fields':{}})[0])
check('a picture link with quotes is refused', not save(KHAL,'threads',{'body':'hi','photo':'x" onerror="alert(1)','category':'general'})[0])
check('a picture link to another site by // is refused', not save(KHAL,'threads',{'body':'hi','photo':'//evil.example/x.png','category':'general'})[0])
check('a storage picture link is fine', save(KHAL,'threads',{'body':'hi','photo':'https://abc.supabase.co/storage/v1/object/public/media/a.jpg','category':'general'})[0])
check('nested picture links are checked too', not save(KHAL,'drafts',{'id':'draft-khal-x','fields':{'coverImage':"');}<script>"}})[0])
ok,out = save(KHAL,'threads',{'body':'hello','category':'general','author':'Ammar'})
check('forum post name comes from the account', ok and json.loads(out).get('author')=='Khalifah', out)
ok,out = save(FIWA,'cases',{'kind':'tip','ref':'FTR-ADMN'})
check('note reference made by the database', ok and json.loads(out).get('ref','').startswith('FTR-') and json.loads(out)['ref']!='FTR-ADMN', out)
check('an oversized record is refused', not save(FIWA,'cases',{'kind':'tip','junk':'x'*30000})[0])
check('a note over 3000 characters is refused', not save(FIWA,'casemsgs',{'caseId':json.loads(out)['id'],'body':'x'*3001,'side':'reader'})[0])

# Typing results must come from real typing (Dec 2026)
KEYS='keys@fiwa.sch.id'
good = {'n': 250, 'bad': 0, 'span': 29800, 'cv': 0.45, 'fast': 2}
check('a person-like result saves', save(KEYS,'typing',{'wpm':90,'acc':97,'raw':95,'ks':good})[0])
check('a result with no keys is refused', not save(KEYS,'typing',{'wpm':95,'acc':97,'raw':96,'_raw':True})[0])
for name, ks in [('keys from a script (not a real keyboard)', dict(good, bad=3)),
                 ('too few keys for the score', dict(good, n=100)),
                 ('a test shorter than 20 seconds', dict(good, span=9000)),
                 ('perfectly even key gaps (a bot)', dict(good, cv=0.02)),
                 ('mostly instant key gaps (a bot)', dict(good, fast=120)),
                 ('keys that are not numbers', dict(good, n='lots'))]:
    check(f'refused: {name}', not save(KEYS,'typing',{'wpm':96,'acc':97,'raw':97,'ks':ks})[0])
raw(f"update public.fitr_records set data = data - 'lastAt' where coll='typing' and owner='{KEYS}'")
check('first result of a test saves', save(KEYS,'typing',{'wpm':97,'acc':97,'raw':98,'ks':good,'_raw':True})[0])
check('a second result within 25 seconds is refused', not save(KEYS,'typing',{'wpm':99,'acc':97,'raw':100,'ks':good,'_raw':True})[0])

# Alpha gate and opening hours (Dec 2026)
TESTER='tester@fiwa.sch.id'
def qt(who, sql, at):
    role = 'anon' if who is None else 'authenticated'
    claims = json.dumps({'email': who} if who else {})
    full = (f"begin; set local role {role}; select set_config('request.jwt.claims', '{claims}', true); "
            f"select set_config('fitr.test_now', '{at}', true); {sql}; commit;")
    r = subprocess.run(DB+['-c',full],capture_output=True,text=True)
    if r.returncode: return False, r.stderr.strip().split('\n')[0].replace('ERROR:  ','')
    return True, '\n'.join(r.stdout.strip().split('\n')[2:])
def gate(who, at='2026-12-07 09:45'): return qt(who, "select public.fitr_gate()", at)[1]
def count(who, coll, at='2026-12-07 09:45'):
    ok,out = qt(who, f"select count(*) from public.fitr_list('{coll}')", at); return int(out) if ok else out
raw("""update public.fitr_records set data='{"gate":"readers","hours":true}' where coll='settings' and id='site'""")
check('student cannot add themselves to the alpha list', not save(FIWA,'readers',{'email':FIWA})[0])
check('Tribunee cannot add readers', not save(KHAL,'readers',{'email':TESTER})[0])
check('admin adds an alpha tester', save(ADMIN,'readers',{'email':TESTER})[0])
check('readers need a FIWA email', not save(ADMIN,'readers',{'email':'x@gmail.com'})[0])
check('only admins see the alpha list', lst(KHAL,'readers')==[] and len(lst(ADMIN,'readers'))==1)
check('student not on the list is kept out', gate(FIWA)=='alpha' and count(FIWA,'articles')==0)
check('guest is kept out during alpha', gate(GUEST)=='alpha' and count(GUEST,'tribunees')==0)
check('public account is kept out during alpha', gate(PUB)=='alpha')
check('kept-out student cannot write', not qt(FIWA, "select public.fitr_save('cases', '{\"kind\":\"tip\"}'::jsonb)", '2026-12-07 09:45')[0])
check('alpha tester gets in during hours', gate(TESTER)=='' and count(TESTER,'tribunees')>0)
check('Tribunee gets in during hours', gate(KHAL)=='')
AKH='akhwat.student@fiwa.sch.id'
raw(f"""insert into public.fitr_records (coll,id,owner,data) values ('readers','rdr-akh','{AKH}','{{"sector":"akhwat"}}')""")
check('akhwat account sees the other-sector screen', gate(AKH)=='sector' and count(AKH,'articles')==0, gate(AKH))
check('akhwat account cannot write', not qt(AKH, "select public.fitr_save('cases', '{\"kind\":\"tip\"}'::jsonb)", '2026-12-07 09:45')[0])
ok,out = qt(AKH, "select public.fitr_access() ->> 'phase'", '2026-12-07 09:45')
check('the closed screen is told the phase (alpha by default)', ok and out=='alpha', out)
# "All FIWA" stories (Dec 2026): akhwat accounts read only shared Literature/External stories, once switched on.
raw("""insert into public.fitr_records (coll,id,owner,data) values
 ('articles','af-lit',null,'{"title":"Rulings 1","section":"literature","audience":"all","body":"<img src=\\"/m/media/af/shared.jpg\\">"}'),
 ('articles','af-int',null,'{"title":"Internal","section":"internal","audience":"all","visibility":"fiwa","body":"<img src=\\"/m/media/af/internal.jpg\\">"}'),
 ('articles','af-ext',null,'{"title":"External","section":"external","visibility":"fiwa"}'),
 ('corrections','af-cor',null,'{"articleId":"af-lit","note":"fixed"}'),
 ('corrections','af-cor2',null,'{"articleId":"af-ext","note":"fixed"}')""")
def ids(who, coll, at='2026-12-07 09:45'):
    ok,out = qt(who, f"select string_agg(v->>'id', ',' order by v->>'id') from public.fitr_list('{coll}') v", at)
    return out if ok else 'ERR '+out
check('All FIWA off: akhwat account reads nothing', count(AKH,'articles')==0)
raw("""update public.fitr_records set data = data || '{"allFiwa": true}' where coll='settings' and id='site'""")
check('All FIWA on: akhwat account still sees the closed gate', gate(AKH)=='sector')
ok,out = qt(AKH, "select public.fitr_access() ->> 'allFiwa'", '2026-12-07 09:45')
check('the site is told to show the All FIWA view', ok and out=='true', out)
check('akhwat account reads only the shared story', ids(AKH,'articles')=='af-lit', ids(AKH,'articles'))
check('Internal News is never shared, even if marked', 'af-int' not in ids(AKH,'articles'))
check('akhwat account sees corrections to shared stories only', ids(AKH,'corrections')=='af-cor', ids(AKH,'corrections'))
check('akhwat account reads no forum, profiles or editions', count(AKH,'threads')==0 and count(AKH,'tribunees')==0 and count(AKH,'editions')==0)
check('akhwat account can open a shared story directly', qt(AKH, "select public.fitr_get('articles','af-lit') ->> 'title'", '2026-12-07 09:45')[1]=='Rulings 1')
check('akhwat account cannot open another story directly', qt(AKH, "select public.fitr_get('articles','af-ext')", '2026-12-07 09:45')[1]=='')
check('akhwat account still cannot write', not qt(AKH, "select public.fitr_save('cases', '{\"kind\":\"tip\"}'::jsonb)", '2026-12-07 09:45')[0])
check('akhwat account sees pictures in shared stories', qt(AKH, "select public.fitr_media_readable('media','af/shared.jpg')", '2026-12-07 09:45')[1]=='t')
check('akhwat account cannot see other pictures', qt(AKH, "select public.fitr_media_readable('media','af/internal.jpg')", '2026-12-07 09:45')[1]=='f')
check('ikhwan reader still sees everything', 'af-ext' in ids(TESTER,'articles') and 'af-int' in ids(TESTER,'articles'))
check('admin marking Internal News as All FIWA is undone', save(ADMIN,'articles',{'id':'af-int','title':'Internal','section':'internal','audience':'all'})[0]
      and raw("select coalesce(data->>'audience','') from public.fitr_records where coll='articles' and id='af-int'")[1]=='')
# The Editors can rename Literature (Dec 2026); nobody else, and nothing else in settings.
def sv(who, item): return qt(who, f"select public.fitr_save('settings', $j${json.dumps(item)}$j$::jsonb)", '2026-12-07 09:45')
check('an Editor can rename Literature', sv(ED,{'id':'sections','literature':'  Literature & Rulings  '})[0])
check('the new name is kept, trimmed', raw("select data->>'literature' from public.fitr_records where coll='settings' and id='sections'")[1]=='Literature & Rulings')
check('the name is all that is kept', raw("select data ? 'gate' from public.fitr_records where coll='settings' and id='sections'")[1]=='f'
      and sv(ED,{'id':'sections','literature':'Lit','gate':'open'})[0]
      and raw("select data ? 'gate' from public.fitr_records where coll='settings' and id='sections'")[1]=='f')
check('a Tribunee who is not an Editor cannot rename it', not sv(KHAL,{'id':'sections','literature':'Mine'})[0])
check('a supervisor cannot rename it', not sv(SUP,{'id':'sections','literature':'Mine'})[0])
check('a reader cannot rename it', not sv(FIWA,{'id':'sections','literature':'Mine'})[0])
check('an empty name is refused', not sv(ED,{'id':'sections','literature':'  '})[0])
check('a name with markup is refused', not sv(ED,{'id':'sections','literature':'<b>x</b>'})[0])
check('an Editor still cannot change the site settings', not sv(ED,{'id':'site','gate':'open'})[0])
check('another setting cannot be made', not sv(ADMIN,{'id':'other','x':1})[0])
check('akhwat account reads the section name', 'sections' in ids(AKH,'settings') and 'site' not in ids(AKH,'settings'), ids(AKH,'settings'))
raw("delete from public.fitr_records where coll='settings' and id='sections'")
raw("""update public.fitr_records set data = data - 'allFiwa' where coll='settings' and id='site'""")
raw("delete from public.fitr_records where id in ('af-lit','af-int','af-ext','af-cor','af-cor2')")
raw("delete from public.fitr_records where coll='readers' and id='rdr-akh'")
for at, open_ in [('2026-12-07 09:29','hours'),('2026-12-07 09:30',''),('2026-12-07 09:59',''),('2026-12-07 10:00','hours'),
                  ('2026-12-07 12:30',''),('2026-12-07 14:09',''),('2026-12-07 14:10','hours'),('2026-12-07 15:30',''),
                  ('2026-12-07 17:49',''),('2026-12-07 17:50','hours'),('2026-12-07 20:00',''),('2026-12-07 20:59',''),
                  ('2026-12-07 21:00','hours'),('2026-12-07 03:00','hours')]:
    check(f'hours at {at[-5:]}: {open_ or "open"}', gate(TESTER, at)==open_, gate(TESTER, at))
check('Tribunee kept out after hours', gate(KHAL,'2026-12-07 22:00')=='hours' and count(KHAL,'tribunees','2026-12-07 22:00')==0)
check('admin gets in after hours', gate(ADMIN,'2026-12-07 22:00')=='')
check('supervisor gets in after hours', gate(SUP,'2026-12-07 22:00')=='')
check('nobody can write after hours', not qt(TESTER, "select public.fitr_save('cases', '{\"kind\":\"tip\"}'::jsonb)", '2026-12-07 22:00')[0])
check('nobody can delete after hours', not qt(KHAL, "select public.fitr_remove('drafts', 'nope')", '2026-12-07 22:00')[0])
ok,out = qt(FIWA, "select public.fitr_access() ->> 'gate'", '2026-12-07 22:00')
check('the closed screen is told why', ok and out=='alpha', out)
check('student cannot open the site with a settings change', not save(FIWA,'settings',{'id':'site','gate':'open','hours':False})[0])
check('Tribunee cannot change opening hours', not save(KHAL,'settings',{'id':'site','gate':'open','hours':False})[0])
check('admin opens the site to everyone', qt(ADMIN, "select public.fitr_save('settings', '{\"id\":\"site\",\"gate\":\"open\",\"hours\":true}'::jsonb)", '2026-12-07 22:00')[0]
      and gate(FIWA)=='' and gate(FIWA,'2026-12-07 22:00')=='hours')
raw("""update public.fitr_records set data='{"gate":"open","hours":false}' where coll='settings' and id='site'""")

print(f'\n{fails} failed'); sys.exit(1 if fails else 0)
