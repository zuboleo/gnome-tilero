import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as layout from '../layout.js';

// Exercise actual extension methods with a deterministic Mutter stand-in.
// This is not a compositor integration test; geometry commits here are synchronous.
const source=readFileSync(new URL('../runtime/extension.js',import.meta.url),'utf8')
    .replace(/^import .*;\s*$/gm,'').replace('export default class Tilero','class Tilero');
const Meta={GrabOp:{MOVING:1,MOVING_UNCONSTRAINED:1025,KEYBOARD_MOVING:257,RESIZING_E:8193}};
const geometry=[{x:0,y:0,width:1920,height:1080},{x:1920,y:0,width:1920,height:1080}];
function fixture(){
    const mock={display:{get_monitor_geometry:m=>geometry[m],get_n_monitors:()=>2},get_pointer:()=>[...mock.pointer],pointer:[2200,400]};
    let monotonic=10000000;
    const Klass=new Function('Extension','Meta','global','GLib',...Object.keys(layout),`${source}\nreturn Tilero;`)(class {},Meta,mock,{get_monotonic_time:()=>monotonic},...Object.values(layout));
    const ext=new Klass(), ws={get_work_area_for_monitor:m=>geometry[m]}, otherWs={get_work_area_for_monitor:m=>geometry[m]};
    mock.workspace_manager={get_active_workspace:()=>ws};
    const pending=new Map(),due=new Map(),dirty=new Set();let nextId=1;
    Object.assign(ext,{_records:new Map(),_groups:new Map(),_dirty:dirty,_grab:null,_active:()=>true,_eligible:()=>true,_order:()=>[0,1],_settings:{get_int:()=>8},_mark:g=>dirty.add(g),_cancel:id=>{pending.delete(id);due.delete(id);},_later:(ms,fn)=>{const id=nextId++;pending.set(id,fn);due.set(id,monotonic+ms*1000);return id;},_pulse:()=>{},_updateHint:()=>{},_apply:(r,t)=>{r.w.frame={...t};r.w.monitor=r.g.m;}});
    function add(m,workspace=ws){const w={monitor:m,frame:{...geometry[m]},max:false,full:false,minimized:false,get_monitor(){return this.monitor;},get_frame_rect(){return this.frame;},workspace,get_workspace(){return this.workspace;},change_workspace(ws){this.workspace=ws;},is_maximized(){return this.max;},is_fullscreen(){return this.full;},unmaximize(){this.max=false;},move_to_monitor(m){this.monitor=m;}};
        const g=ext._group(workspace,m),r={w,g,workspace,lastMonitor:m,pendingMonitor:null,signals:[],mode:'tiled'};g.items.push(r);ext._records.set(w,r);ext._layout(g);return r;}
    function drainDirty(){if(!dirty.size)return;const groups=[...dirty];dirty.clear();groups.forEach(g=>ext._layout(g));}
    function nextDue(limit=Infinity){return [...due].filter(([,at])=>at<=limit).sort((a,b)=>a[1]-b[1]||a[0]-b[0])[0]?.[0];}
    function runOne(id){if(id===undefined||!pending.has(id))return false;const fn=pending.get(id);pending.delete(id);due.delete(id);fn();drainDirty();return true;}
    // Settle quiet-period work in due order, but leave the 500 ms grace expiry
    // for an explicit advance(). This models Mutter callbacks without running
    // cancelled timers or executing a fallback ahead of the quiet period.
    function flush(){const horizon=monotonic+200000;while(true){drainDirty();const id=nextDue();if(id===undefined||due.get(id)>horizon)break;if(due.get(id)>monotonic)monotonic=due.get(id);runOne(id);}drainDirty();}
    function runNext(){const id=nextDue();if(id===undefined)return false;if(due.get(id)>monotonic)monotonic=due.get(id);return runOne(id);}
    function runDue(){const limit=monotonic;let ran=0;while(true){const id=nextDue(limit);if(id===undefined)break;if(runOne(id))ran++;}return ran;}
    function drag(r,m,{max=false,reported=m}={}){ext._grabBegin(r.w,Meta.GrabOp.MOVING);r.w.monitor=reported;r.w.max=max;mock.pointer=[geometry[m].x+250,400];ext._grabEnd(r.w);flush();}
    return {ext,ws,otherWs,mock,add,flush,runNext,runDue,drag,dirty,pending,due,now:()=>monotonic,advance:ms=>{monotonic+=ms*1000;}};
}
test('drag to occupied monitor inserts; source is empty, not swapped',()=>{const {add,drag}=fixture();const a=add(0),b=add(1),src=a.g,dst=b.g;drag(a,1);assert.deepEqual(src.items,[]);assert.deepEqual(dst.items,[b,a]);assert.equal(a.g,dst);assert.equal(b.w.monitor,1);assert.equal(a.w.frame.width,948);});
test('remaining window expands to full work area after transfer; other workspace untouched',()=>{const {add,drag,otherWs}=fixture();const a=add(0),b=add(1),c=add(0),other=add(0,otherWs),before={...other.w.frame};drag(c,1);assert.deepEqual(a.g.items,[a]);assert.deepEqual(a.w.frame,layout.tiles(geometry[0],1)[0]);assert.deepEqual(b.g.items,[b,c]);assert.deepEqual(other.w.frame,before);});
test('native maximized drop still updates ownership and expands source',()=>{const {add,drag,ext,flush}=fixture();const a=add(0),b=add(1),c=add(0);drag(c,1,{max:true});assert.equal(c.g,b.g);assert.equal(c.w.max,false);assert.deepEqual(a.w.frame,layout.tiles(geometry[0],1)[0]);assert.deepEqual(c.w.frame,layout.tiles(geometry[1],2)[1]);});
test('drop uses pointer monitor when compositor still reports source',()=>{const {add,drag}=fixture();const a=add(0),b=add(1);drag(a,1,{reported:0});assert.equal(a.g,b.g);assert.equal(a.w.monitor,1);});
test('full destination leaves moved window floating and source expands',()=>{const {add,drag}=fixture();const a=add(0),c=add(0),dst=add(1).g;add(1);add(1);add(1);drag(c,1);assert.equal(c.g,null);assert.equal(c.mode,'floating');assert.equal(c.w.monitor,1);assert.equal(dst.items.length,4);assert.deepEqual(a.w.frame,layout.tiles(geometry[0],1)[0]);});
test('same-monitor drop still swaps tiles',()=>{const {add,ext,mock,flush}=fixture();const a=add(0),b=add(0);ext._grabBegin(a.w,Meta.GrabOp.MOVING);mock.pointer=[1500,400];ext._grabEnd(a.w);flush();assert.deepEqual(a.g.items,[b,a]);});
test('ambient monitor change of maximized window restores its original monitor without changing ownership',()=>{const f=fixture(),a=f.add(0),b=f.add(1),c=f.add(0);c.w.max=true;c.w.monitor=1;f.ext._monitorChanged(c.w);f.advance(1100);f.runDue();assert.equal(c.g,a.g);assert.equal(c.w.monitor,0);assert.deepEqual(b.g.items,[b]);});

test('existing maximized destination is restored to split after explicit insertion',()=>{const {add,drag,ext,flush}=fixture();const a=add(0),b=add(1),c=add(0);b.w.max=true;drag(c,1);assert.equal(b.w.max,false);assert.deepEqual(b.g.items,[b,c]);assert.deepEqual(a.w.frame,layout.tiles(geometry[0],1)[0]);assert.deepEqual(b.w.frame,layout.tiles(geometry[1],2)[0]);});

// Simulate compositor side effects, including late notifications after the grab finishes.
test('late monitor notification for unrelated destination window cannot exchange windows',()=>{const {add,drag,ext,flush}=fixture();const a=add(0),b=add(1),src=a.g,dst=b.g;drag(a,1);b.w.monitor=0;ext._monitorChanged(b.w);flush();assert.deepEqual(src.items,[]);assert.deepEqual(dst.items,[b,a]);assert.equal(b.w.monitor,1);assert.equal(a.w.monitor,1);});
test('late monitor notification for moved window cannot undo explicit transfer',()=>{const {add,drag,ext,flush}=fixture();const a=add(0),b=add(1),src=a.g;drag(a,1);a.w.monitor=0;ext._monitorChanged(a.w);flush();assert.deepEqual(src.items,[]);assert.deepEqual(b.g.items,[b,a]);assert.equal(a.w.monitor,1);});
test('workspace-changed without actual workspace change cannot reallocate any window',()=>{const {add,drag,ext,flush}=fixture();const a=add(0),b=add(1),src=a.g;drag(a,1);b.w.monitor=0;ext._workspaceChanged(b);ext._monitorChanged(b.w);flush();assert.deepEqual(src.items,[]);assert.deepEqual(b.g.items,[b,a]);assert.equal(b.w.monitor,1);});
test('monitor notifications from own placement do not schedule a transfer',()=>{const {add,ext,flush}=fixture();const a=add(0),b=add(1);b.w.monitor=0;ext._monitorChanged(b.w);flush();assert.deepEqual(a.g.items,[a]);assert.deepEqual(b.g.items,[b]);});
test('notification for old ownership cannot affect a later explicit transfer',()=>{const {add,ext,flush}=fixture();const a=add(0),b=add(1),src=a.g;a.w.monitor=1;ext._monitorChanged(a.w);ext._transfer(a,1,null);flush();assert.deepEqual(src.items,[]);assert.deepEqual(b.g.items,[b,a]);});


// Native workspace transfer: only the selected record changes workspace ownership.
function moveWorkspace(ext,r,ws){r.w.workspace=ws;ext._workspaceChanged(r);}
test('workspace move expands source and inserts into destination on same monitor',()=>{const {ext,add,ws,otherWs,flush}=fixture();const a=add(0),b=add(0),c=add(0,otherWs),d=add(1,otherWs),before={...d.w.frame};moveWorkspace(ext,b,otherWs);flush();assert.deepEqual(a.g.items,[a]);assert.deepEqual(a.w.frame,layout.tiles(geometry[0],1)[0]);assert.deepEqual(c.g.items,[c,b]);assert.equal(b.g.ws,otherWs);assert.deepEqual(d.w.frame,before);assert.equal(b.w.monitor,0);});
test('workspace move from secondary monitor stays on secondary monitor',()=>{const {ext,add,otherWs,flush}=fixture();const a=add(1),b=add(1),c=add(0,otherWs);moveWorkspace(ext,a,otherWs);flush();assert.equal(a.g.m,1);assert.equal(a.g.ws,otherWs);assert.deepEqual(c.g.items,[c]);assert.deepEqual(b.w.frame,layout.tiles(geometry[1],1)[0]);});
test('full workspace destination does not search other monitors or evict',()=>{const {ext,add,otherWs,flush}=fixture();const a=add(0),b=add(0),dst=add(0,otherWs).g;add(0,otherWs);add(0,otherWs);add(0,otherWs);const before=[...dst.items];moveWorkspace(ext,a,otherWs);flush();assert.equal(a.g,null);assert.equal(a.mode,'floating');assert.deepEqual(dst.items,before);assert.equal(ext._group(otherWs,1,false),undefined);assert.deepEqual(b.w.frame,layout.tiles(geometry[0],1)[0]);});
test('floating window stays floating across workspaces and repeated signals',()=>{const {ext,add,otherWs,flush}=fixture();const a=add(0),b=add(0,otherWs);ext._detach(a,'floating');moveWorkspace(ext,a,otherWs);ext._workspaceChanged(a);flush();assert.equal(a.g,null);assert.equal(a.mode,'floating');assert.deepEqual(b.g.items,[b]);});
test('maximized tiled window moves reservation and returns to destination tile',()=>{const {ext,add,otherWs,flush}=fixture();const a=add(0),b=add(0),c=add(0,otherWs);a.w.max=true;moveWorkspace(ext,a,otherWs);flush();assert.equal(a.w.max,true);assert.deepEqual(c.g.items,[c,a]);assert.deepEqual(b.g.items,[b]);a.w.max=false;ext._stateChanged(a);flush();assert.deepEqual(a.w.frame,layout.tiles(geometry[0],2)[1]);});
test('layout before native workspace signal reconciles membership instead of dropping window',()=>{const {ext,add,otherWs,flush}=fixture();const a=add(0),b=add(0),c=add(0,otherWs);a.w.workspace=otherWs;ext._layout(b.g);ext._workspaceChanged(a);flush();assert.deepEqual(b.g.items,[b]);assert.deepEqual(c.g.items,[c,a]);});
test('move into paused workspace leaves window inactive and expands source',()=>{const {ext,add,otherWs,flush}=fixture();const a=add(0),b=add(0);ext._active=ws=>ws!==otherWs;moveWorkspace(ext,a,otherWs);flush();assert.equal(a.mode,'inactive');assert.equal(a.g,null);assert.deepEqual(b.w.frame,layout.tiles(geometry[0],1)[0]);});
test('dynamic workspace notification without changed areas does not retile',()=>{const {ext,add,otherWs,dirty}=fixture();add(0);add(1,otherWs);ext._workareasChanged();assert.equal(dirty.size,0);});
test('genuine changed work area only marks affected group',()=>{const {ext,add,otherWs,dirty}=fixture();const a=add(0),b=add(1,otherWs);otherWs.get_work_area_for_monitor=m=>({...geometry[m],height:1000});ext._workareasChanged();assert.deepEqual([...dirty],[b.g]);assert.equal(dirty.has(a.g),false);});
test('rapid workspace moves do not duplicate a record or alter unrelated group',()=>{const {ext,add,ws,otherWs,flush}=fixture();const a=add(0),b=add(0),c=add(0,otherWs);moveWorkspace(ext,a,otherWs);moveWorkspace(ext,a,ws);flush();assert.deepEqual(b.g.items,[b,a]);assert.deepEqual(c.g.items,[c]);});

test('native workspace then monitor notification uses the confirmed destination',()=>{const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(1,f.otherWs);a.w.workspace=f.otherWs;f.ext._workspaceChanged(a);a.w.monitor=1;f.ext._monitorChanged(a.w);f.flush();assert.equal(a.g.ws,f.otherWs);assert.equal(a.g.m,1);assert.equal(a.w.monitor,1);assert.deepEqual(b.g.items,[b]);assert.deepEqual(c.g.items,[c,a]);});
test('native transfer waits for the 80ms quiet period before committing',()=>{
    const f=fixture(),a=f.add(0),sibling=f.add(0),b=f.add(0,f.otherWs),src=a.g;moveWorkspace(f.ext,a,f.otherWs);
    f.advance(79);assert.equal(f.runDue(),0);assert.equal(a.g,src);
    f.advance(1);assert.equal(f.runDue(),1);assert.equal(a.g.ws,f.otherWs);assert.deepEqual(src.items,[sibling]);assert.deepEqual(a.g.items,[b,a]);
});
test('native monitor then workspace notification uses the confirmed destination',()=>{const f=fixture(),a=f.add(0),c=f.add(1,f.otherWs);a.w.monitor=1;f.ext._monitorChanged(a.w);a.w.workspace=f.otherWs;f.ext._workspaceChanged(a);f.flush();assert.equal(a.g.ws,f.otherWs);assert.equal(a.g.m,1);assert.equal(a.w.monitor,1);assert.deepEqual(c.g.items,[c,a]);});
test('transient monitor notifications settle on the actual destination',()=>{const f=fixture(),a=f.add(0),b=f.add(0);a.w.workspace=f.otherWs;f.ext._workspaceChanged(a);a.w.monitor=1;f.ext._monitorChanged(a.w);a.w.monitor=0;f.ext._monitorChanged(a.w);f.flush();assert.equal(a.g.ws,f.otherWs);assert.equal(a.g.m,0);assert.equal(a.w.monitor,0);assert.deepEqual(b.g.items,[b]);});
test('native grab workspace and monitor changes finalize together',()=>{const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(1,f.otherWs);f.ext._grabBegin(a.w,Meta.GrabOp.MOVING);a.w.workspace=f.otherWs;f.ext._workspaceChanged(a);a.w.monitor=1;f.ext._monitorChanged(a.w);f.mock.pointer=[2200,400];f.ext._grabEnd(a.w);f.flush();assert.equal(a.g.ws,f.otherWs);assert.equal(a.g.m,1);assert.equal(a.w.monitor,1);assert.deepEqual(b.g.items,[b]);assert.deepEqual(c.g.items,[c,a]);});
test('workspace update after grab-op-end is included in the same finalization',()=>{const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(1,f.otherWs);f.ext._grabBegin(a.w,Meta.GrabOp.MOVING);f.ext._grabEnd(a.w);a.w.workspace=f.otherWs;f.ext._workspaceChanged(a);a.w.monitor=1;f.ext._monitorChanged(a.w);f.flush();assert.equal(a.g,c.g);assert.equal(a.w.monitor,1);assert.deepEqual(b.g.items,[b]);});
test('late workspace update after a completed grab is reconciled',()=>{const f=fixture(),a=f.add(0),c=f.add(1,f.otherWs);f.drag(a,1);a.w.workspace=f.otherWs;a.w.monitor=1;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);f.flush();assert.equal(a.g,c.g);assert.equal(a.w.monitor,1);});
test('stale native settle callback cannot undo an explicit transfer',()=>{const f=fixture(),a=f.add(0),b=f.add(1),src=a.g;a.w.workspace=f.otherWs;f.ext._workspaceChanged(a);const stale=[...f.pending.values()].at(-1);a.w.workspace=f.ws;f.ext._transfer(a,1,null);stale();f.flush();assert.equal(a.g,b.g);assert.deepEqual(src.items,[]);assert.deepEqual(b.g.items,[b,a]);});
test('transfer grace expires back to ordinary ambient monitor handling',()=>{const f=fixture(),a=f.add(0),b=f.add(1);f.drag(a,1);assert.ok(a.transferGuard);f.advance(600);a.w.monitor=0;f.ext._monitorChanged(a.w);assert.equal(a.transferGuard,null);assert.equal(a.g,b.g);});
test('grab finalization is atomic when a late workspace arrives after the first callback',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(0),src=a.g,tile=layout.tiles(geometry[0],3)[2];
    f.mock.pointer=[tile.x+tile.width/2,tile.y+tile.height/2];f.ext._grabBegin(a.w,Meta.GrabOp.MOVING);f.ext._grabEnd(a.w);f.runNext();
    a.w.workspace=f.otherWs;a.w.monitor=0;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);f.flush();
    assert.equal(a.g.ws,f.otherWs);assert.deepEqual(src.items,[b,c]);assert.deepEqual(a.g.items,[a]);
});
test('matching overview notification does not end the grace period',()=>{
    const f=fixture(),a=f.add(0),b=f.add(1);f.ext._overviewDragBegin(a.w);f.ext._overviewDragEnd(a.w,false);f.flush();
    a.w.monitor=0;f.ext._monitorChanged(a.w);assert.ok(a.transferGuard);
    a.w.monitor=1;f.ext._monitorChanged(a.w);f.flush();assert.equal(a.g,b.g);assert.equal(a.w.monitor,1);
});
test('rapid reverse native workspace move after commit is not treated as stale',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(0,f.otherWs);moveWorkspace(f.ext,a,f.otherWs);f.flush();
    a.w.workspace=f.ws;a.w.monitor=0;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);f.flush();
    assert.equal(a.g.ws,f.ws);assert.equal(a.g.m,0);assert.deepEqual(b.g.items,[b,a]);assert.deepEqual(c.g.items,[c]);
});
test('floating native transfer ignores a stale origin monitor notification',()=>{
    const f=fixture(),a=f.add(0);f.ext._detach(a,'floating');a.w.workspace=f.otherWs;a.w.monitor=1;f.ext._workspaceChanged(a);f.flush();
    a.w.workspace=f.ws;a.w.monitor=0;f.ext._monitorChanged(a.w);f.flush();f.advance(500);f.runDue();
    assert.equal(a.mode,'floating');assert.equal(a.workspace,f.otherWs);assert.equal(a.w.monitor,1);
});
test('fullscreen native transfer ignores a stale origin monitor notification',()=>{
    const f=fixture(),r=pendingWindow(f,{full:true});f.ext._admit(r);r.w.workspace=f.otherWs;r.w.monitor=1;f.ext._workspaceChanged(r);f.flush();
    r.w.workspace=f.ws;r.w.monitor=0;f.ext._monitorChanged(r.w);f.flush();f.advance(500);f.runDue();
    assert.equal(r.mode,'special');assert.equal(r.workspace,f.otherWs);assert.equal(r.w.monitor,1);assert.equal(r.w.full,true);
});
test('workspace-only grab keeps Mutter monitor instead of pointer monitor',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0,f.otherWs);f.ext._grabBegin(a.w,Meta.GrabOp.MOVING);
    a.w.workspace=f.otherWs;a.w.monitor=0;f.mock.pointer=[2200,400];f.ext._grabEnd(a.w);f.flush();
    assert.equal(a.g.ws,f.otherWs);assert.equal(a.g.m,0);assert.equal(a.w.monitor,0);assert.deepEqual(b.g.items,[b,a]);
});
test('workspace signal without a workspace change cannot reorder a transferred tile',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(1),dst=c.g;f.drag(a,1);
    a.w.monitor=0;f.ext._workspaceChanged(a);f.flush();
    assert.deepEqual(dst.items,[c,a]);assert.equal(a.w.monitor,1);assert.deepEqual(b.g.items,[b]);
});
test('forget cancels native, Overview and grab timers',()=>{
    const f=fixture(),a=f.add(0),b=f.add(1),c=f.add(0,f.otherWs);
    a.w.workspace=f.otherWs;f.ext._workspaceChanged(a);const native=a.transferGuard,nativeIds=[native.id,native.fallbackId];
    f.ext._forget(a);assert.equal(a.transferGuard,null);assert.ok(nativeIds.every(id=>!f.pending.has(id)));
    f.ext._overviewDragBegin(b.w);f.ext._overviewDragEnd(b.w,false);const drag=f.ext._overviewDrag,overviewIds=[drag.id,drag.fallbackId];
    f.ext._forget(b);assert.ok(overviewIds.every(id=>!f.pending.has(id)));
    f.ext._grabBegin(c.w,Meta.GrabOp.MOVING);f.ext._grabEnd(c.w);const grab=f.ext._grab,grabIds=[grab.id,grab.fallbackId];
    f.ext._forget(c);assert.equal(f.ext._grab,null);assert.ok(grabIds.every(id=>!f.pending.has(id)));
});

test('forget cancels the delayed transfer-settle callback',()=>{
    const f=fixture(),a=f.add(0),b=f.add(1);f.ext._transfer(a,1,null);
    const id=a.settleId;assert.ok(id&&f.pending.has(id));
    f.ext._forget(a);assert.equal(a.settleId,0);assert.equal(f.pending.has(id),false);
});
test('forget cancels a cancelled Overview tombstone',()=>{
    const f=fixture(),a=f.add(0);
    f.ext._overviewDragBegin(a.w);f.ext._overviewDragEnd(a.w,true);f.flush();f.advance(600);f.runDue();
    const cancelled=a.cancelledOverview;assert.ok(cancelled?.expiryId);
    f.ext._forget(a);
    assert.equal(a.cancelledOverview,null);assert.equal(f.pending.has(cancelled.expiryId),false);
});
test('grab reopen does not resurrect a sibling floated after commit',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(0),src=a.g,tile=layout.tiles(geometry[0],3)[2];
    f.mock.pointer=[tile.x+tile.width/2,tile.y+tile.height/2];f.ext._grabBegin(a.w,Meta.GrabOp.MOVING);f.ext._grabEnd(a.w);f.runNext();
    f.ext._toggleFloating(b.w);
    a.w.workspace=f.otherWs;a.w.monitor=0;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);f.flush();
    assert.equal(b.mode,'floating');assert.equal(b.g,null);assert.equal(f.ext._records.has(b.w),true);assert.equal(src.items.includes(b),false);assert.equal(a.g.ws,f.otherWs);
});
test('grab reopen does not resurrect a moved window after its state changes',()=>{
    const f=fixture(),a=f.add(0),b=f.add(1),src=a.g;f.add(1);f.add(1);f.add(1);
    f.ext._grabBegin(a.w,Meta.GrabOp.MOVING);a.w.monitor=1;f.mock.pointer=[2200,400];f.ext._grabEnd(a.w);f.runNext();
    assert.equal(a.mode,'floating');assert.equal(a.g,null);assert.ok(a.transferGuard?.grab);
    a.w.minimized=true;f.ext._detach(a,'minimized');
    a.w.workspace=f.otherWs;a.w.monitor=0;f.ext._workspaceChanged(a);
    assert.equal(a.mode,'minimized');assert.equal(a.g,null);assert.equal(src.items.includes(a),false);
    f.ext._monitorChanged(a.w);f.flush();
    assert.equal(a.mode,'minimized');assert.equal(a.g,null);assert.equal(a.workspace,f.otherWs);
});
test('grab reopen does not resurrect an unmanaged sibling',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(0),src=a.g,tile=layout.tiles(geometry[0],3)[2];
    f.mock.pointer=[tile.x+tile.width/2,tile.y+tile.height/2];f.ext._grabBegin(a.w,Meta.GrabOp.MOVING);f.ext._grabEnd(a.w);f.runNext();
    f.ext._forget(b);
    a.w.workspace=f.otherWs;a.w.monitor=0;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);f.flush();
    assert.equal(f.ext._records.has(b.w),false);assert.equal(src.items.includes(b),false);assert.equal(a.g.ws,f.otherWs);
});
test('grab reopen yields to a newer sibling transfer',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(0),src=a.g,tile=layout.tiles(geometry[0],3)[2];
    f.mock.pointer=[tile.x+tile.width/2,tile.y+tile.height/2];f.ext._grabBegin(a.w,Meta.GrabOp.MOVING);f.ext._grabEnd(a.w);f.runNext();
    assert.deepEqual(src.items,[c,b,a]);
    b.w.workspace=f.otherWs;f.ext._workspaceChanged(b);assert.equal(b.transferGuard?.phase,'observing');
    a.w.monitor=1;f.ext._monitorChanged(a.w);f.flush();
    assert.equal(b.g.ws,f.otherWs);assert.deepEqual(src.items,[c,a]);assert.equal(a.g,src);
});
test('cancelled overview ignores late destination after grace expiry',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),src=a.g;
    // Record the cancelled destination before ending; only its late notifications are stale.
    f.ext._overviewDragBegin(a.w);a.w.workspace=f.otherWs;a.w.monitor=1;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);
    f.ext._overviewDragEnd(a.w,true);f.flush();f.advance(600);f.runDue();
    assert.equal(a.transferGuard,null);assert.ok(a.cancelledOverview);
    a.w.workspace=f.otherWs;a.w.monitor=1;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);f.flush();
    assert.equal(a.g,src);assert.equal(a.w.workspace,f.ws);assert.equal(a.w.monitor,0);assert.deepEqual(src.items,[a,b]);
});
test('cancelled Overview tombstone allows a genuine later workspace transfer',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(1,f.otherWs),src=a.g;
    f.ext._overviewDragBegin(a.w);f.ext._overviewDragEnd(a.w,true);f.flush();f.advance(600);f.runDue();
    assert.ok(a.cancelledOverview);
    a.w.workspace=f.otherWs;a.w.monitor=1;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);f.flush();
    assert.equal(a.g.ws,f.otherWs);assert.equal(a.g.m,1);assert.equal(a.w.workspace,f.otherWs);assert.equal(a.w.monitor,1);
    assert.deepEqual(src.items,[b]);assert.ok(c.g.items.includes(a));
});
test('monitor-first reverse workspace transfer is not rolled back',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(0,f.otherWs);moveWorkspace(f.ext,a,f.otherWs);a.w.monitor=1;f.ext._monitorChanged(a.w);f.flush();
    a.w.workspace=f.ws;a.w.monitor=0;f.ext._monitorChanged(a.w);f.ext._workspaceChanged(a);f.flush();
    assert.equal(a.g.ws,f.ws);assert.equal(a.g.m,0);assert.deepEqual(b.g.items,[b,a]);assert.deepEqual(c.g.items,[c]);
});
test('monitor-first reverse transfer waits for a later workspace notification',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(0,f.otherWs);moveWorkspace(f.ext,a,f.otherWs);a.w.monitor=1;f.ext._monitorChanged(a.w);f.flush();
    a.w.monitor=0;f.ext._monitorChanged(a.w);a.w.workspace=f.ws;f.ext._workspaceChanged(a);f.flush();
    assert.equal(a.g.ws,f.ws);assert.equal(a.g.m,0);assert.deepEqual(b.g.items,[b,a]);assert.deepEqual(c.g.items,[c]);
});
test('delayed reverse workspace notification cancels stale-origin restoration',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(0,f.otherWs);
    moveWorkspace(f.ext,a,f.otherWs);a.w.monitor=1;f.ext._monitorChanged(a.w);f.flush();
    const guard=a.transferGuard;assert.ok(guard);
    a.w.workspace=f.ws;a.w.monitor=0;f.ext._monitorChanged(a.w);
    f.advance(100);f.runDue();assert.ok(f.now()<guard.expiresAt);
    f.ext._workspaceChanged(a);f.flush();
    assert.equal(a.g.ws,f.ws);assert.equal(a.g.m,0);assert.equal(a.w.workspace,f.ws);assert.equal(a.w.monitor,0);
    assert.ok(b.g.items.includes(a));assert.equal(c.g.items.includes(a),false);
});
test('guard expiry restores a stale-origin monitor when its deferral is pending',()=>{
    const f=fixture(),a=f.add(0),b=f.add(1);f.drag(a,1);
    const guard=a.transferGuard;assert.ok(guard);
    const remaining=guard.expiresAt-f.now();assert.ok(remaining>20000);
    f.advance((remaining-20000)/1000);a.w.monitor=0;f.ext._monitorChanged(a.w);
    f.advance(20);f.runDue();
    assert.equal(a.transferGuard,null);assert.equal(a.w.monitor,1);assert.equal(a.g,b.g);
});
test('synchronous restoration notifications do not start a replacement guard',()=>{
    const f=fixture(),a=f.add(0),guard=f.ext._setTransferGuard(a,'native',a.g,f.otherWs,1);
    a.w.change_workspace=ws=>{a.w.workspace=ws;f.ext._workspaceChanged(a);};
    f.ext._restoreGuardPosition(guard);
    assert.equal(a.w.workspace,f.otherWs);assert.equal(a.w.monitor,1);assert.equal(a.transferGuard,guard);assert.equal(guard.phase,'grace');
});
test('expired stale workspace event is consumed after physical restoration',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(0,f.otherWs);
    moveWorkspace(f.ext,a,f.otherWs);a.w.monitor=1;f.ext._monitorChanged(a.w);f.flush();
    const guard=a.transferGuard;assert.ok(guard);
    a.w.workspace=f.ws;a.w.monitor=0;f.ext._monitorChanged(a.w);
    f.ext._cancel(guard.expiryId);f.advance(600);f.ext._workspaceChanged(a);
    assert.equal(a.transferGuard,null);assert.equal(a.g.ws,f.otherWs);assert.equal(a.w.workspace,f.otherWs);assert.equal(a.w.monitor,1);
    assert.deepEqual(b.g.items,[b]);assert.equal(c.g.items.includes(a),false);assert.ok(a.g.items.includes(a));
});
test('expired cancelled overview event is consumed into tombstone',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),src=a.g;
    f.ext._overviewDragBegin(a.w);a.w.workspace=f.otherWs;a.w.monitor=1;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);
    f.ext._overviewDragEnd(a.w,true);f.flush();
    const guard=a.transferGuard;assert.ok(guard&&guard.cancelled);
    f.ext._cancel(guard.expiryId);f.advance(600);
    a.w.workspace=f.otherWs;a.w.monitor=1;f.ext._workspaceChanged(a);
    assert.equal(a.transferGuard,null);assert.ok(a.cancelledOverview);
    assert.equal(a.w.workspace,f.ws);assert.equal(a.w.monitor,0);assert.deepEqual(src.items,[a,b]);
});
test('workspace event with stale monitor defers restoration to expiry',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(0,f.otherWs);
    moveWorkspace(f.ext,a,f.otherWs);a.w.monitor=1;f.ext._monitorChanged(a.w);f.flush();
    const guard=a.transferGuard;assert.ok(guard);
    a.w.monitor=0;f.ext._workspaceChanged(a);
    assert.equal(a.w.monitor,0);assert.equal(guard.staleWs,f.otherWs);assert.equal(guard.staleM,0);
    f.advance(500);f.runDue();
    assert.equal(a.transferGuard,null);assert.equal(a.w.monitor,1);assert.equal(a.g.ws,f.otherWs);assert.equal(a.g.m,1);
});
test('fullscreen exit during native observing is applied after finalization',()=>{
    const f=fixture(),r=pendingWindow(f,{full:true});f.ext._admit(r);r.w.workspace=f.otherWs;f.ext._workspaceChanged(r);
    r.w.full=false;f.ext._queueState(r);f.advance(50);f.runDue();f.advance(30);f.runDue();f.flush();
    assert.equal(r.w.full,false);assert.equal(r.mode,'tiled');assert.ok(r.g);assert.equal(r.g.ws,f.otherWs);
});
test('fullscreen state callback cannot bypass a newly observing workspace transfer',()=>{
    const f=fixture(),r=pendingWindow(f,{full:true});f.ext._admit(r);
    r.w.workspace=f.otherWs;r.w.monitor=1;r.w.full=false;f.ext._queueState(r);
    f.advance(50);f.runDue();
    assert.equal(r.g,null);assert.equal(r.transferGuard?.phase,'observing');
    f.advance(30);f.runDue();f.flush();
    assert.equal(r.mode,'tiled');assert.equal(r.g.ws,f.otherWs);assert.equal(r.g.m,1);assert.equal(r.w.monitor,1);
});
test('fullscreen exit uses the confirmed destination monitor without a saved slot',()=>{
    const f=fixture(),r=pendingWindow(f,{full:true});f.ext._admit(r);
    r.w.workspace=f.otherWs;r.w.monitor=1;f.ext._workspaceChanged(r);f.flush();
    assert.equal(r.mode,'special');assert.equal(r.lastMonitor,1);
    r.w.full=false;f.ext._queueState(r);f.advance(50);f.runDue();f.flush();
    assert.equal(r.mode,'tiled');assert.equal(r.g.ws,f.otherWs);assert.equal(r.g.m,1);assert.equal(r.w.monitor,1);
});
test('fullscreen exit during Overview drag is applied after finalization',()=>{
    const f=fixture(),r=pendingWindow(f,{full:true});f.ext._admit(r);f.ext._overviewDragBegin(r.w);f.ext._overviewDragEnd(r.w,false);
    r.w.full=false;f.ext._queueState(r);f.advance(50);f.runDue();f.advance(30);f.runDue();f.flush();
    assert.equal(r.w.full,false);assert.equal(r.mode,'tiled');assert.ok(r.g);
});
test('grace expiry releases guard and grab snapshots without another event',()=>{
    const f=fixture(),a=f.add(0),b=f.add(1);f.drag(a,1);const guard=a.transferGuard,grab=guard?.grab,expiryId=guard?.expiryId;
    assert.ok(guard&&grab&&expiryId);f.advance(500);f.runDue();
    assert.equal(a.transferGuard,null);assert.equal(guard.grab,null);assert.equal(grab.operationBase,null);assert.equal(grab.committedSnapshot,null);assert.equal(f.pending.has(expiryId),false);
});

test('flush skips a timer cancelled by an earlier due callback',()=>{
    const f=fixture();let ran=false;let second=0;
    f.ext._later(0,()=>f.ext._cancel(second));second=f.ext._later(0,()=>{ran=true;});f.flush();assert.equal(ran,false);
});
test('native observing fallback still commits after the quiet callback is cancelled',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0,f.otherWs),src=a.g;moveWorkspace(f.ext,a,f.otherWs);
    const guard=a.transferGuard;f.ext._cancel(guard.id);f.advance(500);f.runDue();
    assert.equal(a.g.ws,f.otherWs);assert.deepEqual(src.items,[]);assert.deepEqual(a.g.items,[b,a]);
});

test('grab bounded fallback finalizes when its quiet callback is cancelled',()=>{
    const f=fixture(),a=f.add(0),b=f.add(1);f.ext._grabBegin(a.w,Meta.GrabOp.MOVING);f.ext._grabEnd(a.w);
    const grab=f.ext._grab;f.ext._cancel(grab.id);f.advance(500);f.runDue();
    assert.equal(f.ext._grab,null);assert.equal(grab.finalized,true);assert.equal(a.transferGuard?.kind,'grab');
});
test('Overview bounded fallback finalizes when its quiet callback is cancelled',()=>{
    const f=fixture(),a=f.add(0),b=f.add(1);f.ext._overviewDragBegin(a.w);f.ext._overviewDragEnd(a.w,false);
    const drag=f.ext._overviewDrag;f.ext._cancel(drag.id);f.advance(500);f.runDue();
    assert.equal(f.ext._overviewDrag,null);assert.equal(drag.finalized,true);assert.equal(a.transferGuard?.kind,'overview');
});
test('window admitted on a background workspace is tiled when that workspace activates',()=>{
    const f=fixture();f.ext._active=ws=>ws===f.ws;
    const r=pendingWindow(f);r.w.workspace=f.otherWs;
    f.ext._admit(r);assert.equal(r.mode,'inactive');
    f.ext._active=ws=>ws===f.otherWs;
    f.ext._reconcileWorkspace(f.otherWs);f.flush();
    assert.equal(r.mode,'tiled');assert.equal(r.g.ws,f.otherWs);assert.equal(r.g.m,0);
    assert.deepEqual(r.w.frame,layout.tiles(geometry[0],1)[0]);
});
test('excluded window on a background workspace is retiled on activation',()=>{
    const f=fixture();f.ext._active=ws=>ws===f.ws;
    const r=pendingWindow(f);r.w.workspace=f.otherWs;r.mode='excluded';
    f.ext._active=ws=>ws===f.otherWs;
    f.ext._reconcileWorkspace(f.otherWs);f.flush();
    assert.equal(r.mode,'tiled');assert.equal(r.g.ws,f.otherWs);
});
test('removing an app from the ignore list retiles its excluded windows',()=>{
    const f=fixture();let ignored=new Set(['x']);f.ext._ignored=()=>ignored.has('x');
    const a=f.add(0);
    f.ext._settingChanged('ignored-apps');assert.equal(a.mode,'excluded');assert.equal(a.g,null);
    ignored.clear();
    f.ext._settingChanged('ignored-apps');f.flush();
    assert.equal(a.mode,'tiled');assert.ok(a.g);
});

// Exact report: ChatGPT + Chromium on A, terminal on B; native snap and a late
// physical movement of the terminal are simulated separately from membership.
test('reported three-window scenario retains terminal on B and splits both windows',()=>{const {add,drag,ext,flush}=fixture();const chat=add(0),browser=add(0),terminal=add(1);drag(browser,1,{max:true});terminal.w.monitor=0;terminal.w.max=true;ext._monitorChanged(terminal.w);flush();assert.deepEqual(chat.g.items,[chat]);assert.deepEqual(terminal.g.items,[terminal,browser]);assert.equal(browser.w.max,false);assert.equal(terminal.w.monitor,1);assert.deepEqual(chat.w.frame,layout.tiles(geometry[0],1)[0]);});
test('layouts on destination wait until active drag is finished',()=>{const {add,ext,mock,flush}=fixture();const a=add(0),b=add(1),c=add(0);ext._grabBegin(c.w,Meta.GrabOp.MOVING);ext._layout(b.g);assert.equal(ext._grab.deferred.has(b.g),true);mock.pointer=[2200,400];ext._grabEnd(c.w);flush();assert.deepEqual(a.g.items,[a]);assert.deepEqual(b.g.items,[b,c]);});
test('resize crossing a monitor boundary cannot change ownership',()=>{const {add,ext,flush}=fixture();const a=add(0),b=add(1);ext._grabBegin(a.w,Meta.GrabOp.RESIZING_E);a.w.monitor=1;ext._grabEnd(a.w);flush();assert.equal(a.g.m,0);assert.deepEqual(b.g.items,[b]);});
test('native edge setting is restored to original explicit value or default',()=>{const ext=fixture().ext;for(const previous of [null,{value:true}]){let restored='';const settings={get_boolean:()=>false,set_value:(k,v)=>{restored=v;},reset:()=>{restored='default';}};ext._nativeEdge={settings,previous};ext._restoreNativeEdge();assert.equal(restored,previous??'default');assert.equal(ext._nativeEdge,null);}});

test('real geometry application separates monitor transition from bounded resize retry',()=>{
    const f=fixture(),ext=f.ext,a=f.add(0),b=f.add(1);const target=layout.tiles(geometry[1],2)[1];
    // First resize request is ignored; verify retries after the staged monitor move.
    const apply=Object.getPrototypeOf(ext)._apply;ext._apply=apply;ext._motion=()=>false;
    a.g.items.splice(a.g.items.indexOf(a),1);a.g=b.g;b.g.items.push(a);
    let calls=0,moves=0;a.w.move_to_monitor=m=>{moves++;a.w.monitor=m;};
    a.w.move_resize_frame=(_user,x,y,width,height)=>{calls++;if(calls===2){a.w.frame={x,y,width,height};a.w.monitor=1;}};
    ext._apply(a,target);assert.equal(calls,0);assert.equal(moves,1);f.flush();f.advance(500);f.runDue();
    assert.equal(calls,2);assert.equal(moves,1);assert.equal(a.g,b.g);assert.deepEqual(a.w.frame,target);
});


// Regression: two half-sized windows on each monitor, then drag one across.
for(const [from,to] of [[0,1],[1,0]])test(`2+2 becomes 1+3, monitor ${from} to ${to}`,()=>{
    const {add,drag}=fixture();const a=add(from),b=add(from),c=add(to),d=add(to);
    const src=a.g,dst=c.g;drag(b,to);
    assert.deepEqual(src.items,[a]);assert.deepEqual(dst.items,[c,d,b]);
    assert.deepEqual(a.w.frame,layout.tiles(geometry[from],1)[0]);
    assert.deepEqual(dst.items.map(r=>r.w.frame),layout.tiles(geometry[to],3));
    assert.equal(a.w.monitor,from);assert.ok(dst.items.every(r=>r.w.monitor===to));
});
test('2+2 to 1+3 chooses full-height half for existing tall window if necessary',()=>{
    const {add,drag}=fixture();const a=add(0),b=add(0),c=add(1),d=add(1);
    c.w.get_min_size=()=>[true,200,800];drag(b,1);
    assert.deepEqual(a.g.items,[a]);assert.deepEqual(d.g.items,[d,c,b]);
    assert.deepEqual(c.w.frame,layout.tiles(geometry[1],3)[1]);
});
test('2+2 to 1+3 chooses half for newcomer with large minimum height',()=>{
    const {add,drag}=fixture();const a=add(0),b=add(0),c=add(1),d=add(1);
    b.w.get_min_size=()=>[true,200,800];drag(b,1);
    assert.deepEqual(a.g.items,[a]);assert.deepEqual(c.g.items,[c,b,d]);
});
test('incompatible 3-window destination retains both existing windows, newcomer floats',()=>{
    const {add,drag}=fixture();const a=add(0),b=add(0),c=add(1),d=add(1);
    c.w.get_min_size=()=>[true,200,800];d.w.get_min_size=()=>[true,200,800];drag(b,1);
    assert.deepEqual(a.g.items,[a]);assert.deepEqual(c.g.items,[c,d]);assert.equal(b.mode,'floating');
});
function pendingWindow(f,{max=false,full=false}={}){const r=f.add(0);r.g.items.splice(r.g.items.indexOf(r),1);r.g=null;r.mode='pending';r.w.max=max;r.w.full=full;return r;}
test('newly opened maximized window is unmaximized and tiled after settling',()=>{
    const f=fixture(),r=pendingWindow(f,{max:true});f.ext._admit(r);assert.equal(r.mode,'pending');f.flush();assert.equal(r.mode,'tiled');assert.equal(r.w.max,false);
});
test('newly opened true fullscreen window stays native',()=>{
    const f=fixture(),r=pendingWindow(f,{full:true});f.ext._admit(r);f.flush();assert.equal(r.mode,'special');assert.equal(r.w.full,true);assert.equal(r.g,null);
});
test('unmaximize failure is bounded and does not allocate a fake tile',()=>{
    const f=fixture(),r=pendingWindow(f,{max:true});let attempts=0;r.w.unmaximize=()=>{attempts++;};f.ext._admit(r);
    f.advance(120);f.runDue();f.advance(120);f.runDue();f.advance(120);f.runDue();
    assert.equal(attempts,3);assert.equal(r.mode,'special');assert.equal(r.g,null);
});
test('user maximize of already tiled window preserves reservation',()=>{
    const f=fixture(),r=f.add(0);r.w.max=true;f.ext._stateChanged(r);f.flush();assert.equal(r.w.max,true);assert.equal(r.mode,'tiled');assert.equal(r.g.items[0],r);
});

test('overview drag across monitor and workspace preserves destination',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(1,f.otherWs);
    f.ext._overviewDragBegin(a.w);
    a.w.monitor=1;f.ext._monitorChanged(a.w);
    a.w.workspace=f.otherWs;f.ext._workspaceChanged(a);
    f.ext._overviewDragEnd(a.w,false);f.flush();
    assert.equal(a.g,c.g);assert.equal(a.w.monitor,1);
    assert.deepEqual(b.w.frame,layout.tiles(geometry[0],1)[0]);
});
test('overview drag end before monitor notification still uses destination',()=>{
    const f=fixture(),a=f.add(0),b=f.add(1);
    f.ext._overviewDragBegin(a.w);f.ext._overviewDragEnd(a.w,false);
    a.w.monitor=1;f.ext._monitorChanged(a.w);f.flush();
    assert.equal(a.g,b.g);assert.equal(a.w.monitor,1);
});
test('cancelled overview drag does not change ownership',()=>{
    const f=fixture(),a=f.add(0),src=a.g;
    f.ext._overviewDragBegin(a.w);f.ext._overviewDragEnd(a.w,true);
    f.ext._overviewDragEnd(a.w,false);f.flush();assert.equal(a.g,src);
});
test('overview drop on full monitor leaves window floating there',()=>{
    const f=fixture(),a=f.add(0),dst=f.add(1).g;f.add(1);f.add(1);f.add(1);
    f.ext._overviewDragBegin(a.w);a.w.monitor=1;f.ext._monitorChanged(a.w);
    f.ext._overviewDragEnd(a.w,false);f.flush();
    assert.equal(a.mode,'floating');assert.equal(a.w.monitor,1);assert.equal(dst.items.length,4);
});
test('late monitor after overview finalization updates the destination',()=>{
    const f=fixture(),a=f.add(0),b=f.add(1);
    f.ext._overviewDragBegin(a.w);f.ext._overviewDragEnd(a.w,false);f.flush();
    a.w.monitor=1;f.ext._monitorChanged(a.w);f.flush();
    assert.equal(a.g,b.g);assert.equal(a.w.monitor,1);
});
test('late workspace and monitor after overview finalization update both destinations',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(1,f.otherWs);
    f.ext._overviewDragBegin(a.w);f.ext._overviewDragEnd(a.w,false);f.flush();
    a.w.workspace=f.otherWs;a.w.monitor=1;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);f.flush();
    assert.equal(a.g,c.g);assert.equal(a.w.monitor,1);assert.deepEqual(b.g.items,[b]);
});
test('workspace during overview drag and later monitor notification preserve both',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(1,f.otherWs);
    f.ext._overviewDragBegin(a.w);a.w.workspace=f.otherWs;f.ext._workspaceChanged(a);
    f.ext._overviewDragEnd(a.w,false);f.flush();a.w.monitor=1;f.ext._monitorChanged(a.w);f.flush();
    assert.equal(a.g,c.g);assert.equal(a.w.monitor,1);assert.deepEqual(b.g.items,[b]);
});
test('transient overview monitor notifications do not change ownership',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),src=a.g;
    f.ext._overviewDragBegin(a.w);a.w.monitor=1;f.ext._monitorChanged(a.w);a.w.monitor=0;f.ext._monitorChanged(a.w);
    f.ext._overviewDragEnd(a.w,false);f.flush();assert.equal(a.g,src);assert.equal(a.w.monitor,0);assert.deepEqual(b.g.items,[a,b]);
});
test('overview move into a full destination workspace floats on the confirmed monitor',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),dst=f.add(1,f.otherWs).g;f.add(1,f.otherWs);f.add(1,f.otherWs);f.add(1,f.otherWs);
    f.ext._overviewDragBegin(a.w);a.w.workspace=f.otherWs;a.w.monitor=1;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);f.ext._overviewDragEnd(a.w,false);f.flush();
    assert.equal(a.g,null);assert.equal(a.mode,'floating');assert.equal(a.w.monitor,1);assert.equal(dst.items.length,4);assert.deepEqual(b.g.items,[b]);
});
test('maximized overview transfer keeps its native state and destination reservation',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),c=f.add(1,f.otherWs);a.w.max=true;
    f.ext._overviewDragBegin(a.w);a.w.workspace=f.otherWs;a.w.monitor=1;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);f.ext._overviewDragEnd(a.w,false);f.flush();
    assert.equal(a.g,c.g);assert.equal(a.w.max,true);assert.deepEqual(c.g.items,[c,a]);assert.deepEqual(b.g.items,[b]);
    a.w.max=false;f.ext._stateChanged(a);f.flush();assert.deepEqual(a.w.frame,layout.tiles(geometry[1],2)[1]);
});
test('fullscreen window remains native across a native workspace transfer',()=>{
    const f=fixture(),r=pendingWindow(f,{full:true});f.ext._admit(r);r.w.workspace=f.otherWs;r.w.monitor=1;f.ext._workspaceChanged(r);f.flush();
    assert.equal(r.mode,'special');assert.equal(r.g,null);assert.equal(r.w.full,true);assert.equal(r.w.monitor,1);
});
test('late overview events keep a floating full-destination window on the new native destination',()=>{
    const f=fixture(),a=f.add(0),dst=f.add(1,f.otherWs).g;f.add(1,f.otherWs);f.add(1,f.otherWs);f.add(1,f.otherWs);
    f.ext._overviewDragBegin(a.w);a.w.workspace=f.otherWs;a.w.monitor=1;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);f.ext._overviewDragEnd(a.w,false);f.flush();
    a.w.monitor=0;f.ext._monitorChanged(a.w);f.flush();assert.equal(a.mode,'floating');assert.equal(a.g,null);assert.equal(a.workspace,f.otherWs);assert.equal(a.w.monitor,0);assert.equal(dst.items.length,4);
});
test('cancelled overview drag ignores and restores late destination notifications',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0),src=a.g;f.ext._overviewDragBegin(a.w);f.ext._overviewDragEnd(a.w,true);f.flush();
    a.w.workspace=f.otherWs;a.w.monitor=1;f.ext._workspaceChanged(a);f.ext._monitorChanged(a.w);f.flush();assert.equal(a.g,src);assert.equal(a.w.monitor,0);assert.deepEqual(b.g.items,[a,b]);
});
test('activation repairs stale geometry only in activated workspace',()=>{
    const f=fixture(),a=f.add(0),b=f.add(1,f.otherWs);
    a.w.frame.x+=30;b.w.frame.x+=30;const before={...b.w.frame};
    f.ext._reconcileWorkspace(f.ws);f.flush();
    assert.deepEqual(a.w.frame,layout.tiles(geometry[0],1)[0]);assert.deepEqual(b.w.frame,before);
});

test('client tab-bar resize restores the existing tile without changing ratios',()=>{
    const f=fixture(),a=f.add(0),b=f.add(0);
    a.target={...a.w.frame};const ratios={...a.g.ratios},before={...b.w.frame};
    a.w.frame.height+=30;f.ext._queueGeometryCheck(a);f.ext._queueGeometryCheck(a);f.flush();
    assert.deepEqual(a.w.frame,a.target);assert.deepEqual(a.g.ratios,ratios);assert.deepEqual(b.w.frame,before);
});
test('client move restores tile position',()=>{
    const f=fixture(),a=f.add(0);a.target={...a.w.frame};a.w.frame.x+=20;
    f.ext._queueGeometryCheck(a);f.flush();assert.deepEqual(a.w.frame,a.target);
});
test('geometry check ignores native grab and pending verification',()=>{
    const f=fixture(),a=f.add(0);a.target={...a.w.frame};a.w.frame.height+=30;
    f.ext._grabBegin(a.w,Meta.GrabOp.RESIZING_E);f.ext._queueGeometryCheck(a);f.flush();
    assert.equal(a.w.frame.height,a.target.height+30);
    f.ext._grab=null;a.verifyId=123;f.ext._queueGeometryCheck(a);f.flush();
    assert.equal(a.w.frame.height,a.target.height+30);
});
test('geometry check ignores floating, hidden, and overview-dragged windows',()=>{
    const f=fixture(),a=f.add(0),hidden=f.add(1,f.otherWs);
    a.target={...a.w.frame};hidden.target={...hidden.w.frame};
    a.w.frame.x+=30;hidden.w.frame.x+=30;
    f.ext._queueGeometryCheck(hidden);f.ext._overviewDragBegin(a.w);a.target={...layout.tiles(geometry[0],1)[0]};
    f.ext._queueGeometryCheck(a);f.flush();assert.equal(a.w.frame.x,a.target.x+30);
    assert.equal(hidden.w.frame.x,hidden.target.x+30);
    f.ext._overviewDrag=null;f.ext._detach(a,'floating');f.ext._queueGeometryCheck(a);f.flush();
    assert.equal(a.mode,'floating');
});
test('geometry repair is bounded when a client repeatedly refuses its tile',()=>{
    const f=fixture(),a=f.add(0);a.target={...a.w.frame};let attempts=0;
    f.ext._apply=()=>{attempts++;};a.w.frame.height+=30;
    for(let i=0;i<6;i++){f.ext._queueGeometryCheck(a);f.flush();}
    assert.equal(attempts,3);
});
