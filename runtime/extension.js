import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {LIMIT, defaultRatios, monitorOrder, candidates, tiles, contains, sameRect, directionalIndex, resizedRatios, effectiveGaps, hintRect} from './layout.js';

const KEYS=['toggle-tiling','toggle-floating','swap-left','swap-right','swap-up','swap-down'];
const rect = r => ({x:r.x,y:r.y,width:r.width,height:r.height});
export default class Tilero {
    constructor(host, release, path) {this._host=host;this.metadata={...host?.metadata,'version-name':release?.version,version:release?.build};this.path=path;this.uuid=host?.uuid;}
    getSettings(){return this._host.getSettings();}
    openPreferences(){return this._host.openPreferences();}
    enable() {
        this._settings=this.getSettings(); this._tracker=Shell.WindowTracker.get_default();
        this._records=new Map(); this._groups=new Map(); this._paused=new Set();
        this._signals=[]; this._sources=new Set(); this._dirty=new Set(); this._keys=[]; this._animations=new Map(); this._operationGeneration=0;
        this._alive=true; this._nativeEdge=null; this._grab=null; this._overviewDrag=null; this._lastFocus=null; this._flushId=0; this._pulseId=0; this._hintRestackId=0;
        try {
            this._hint=new St.Widget({style_class:'tilero-hint',reactive:false,can_focus:false,visible:false});
            global.window_group.add_child(this._hint);
            this._syncNativeEdge();
            this._buildPanel();
            console.log(`[Tilero] enabled ${this.metadata['version-name']}`);
            this._connect(global.display,'window-created',(_d,w)=>this._watch(w,false));
            this._connect(global.display,'notify::focus-window',()=>this._focusChanged());
            this._connect(global.display,'restacked',()=>this._queueHintRestack());
            this._connect(global.window_group,'child-added',()=>this._queueHintRestack());
            this._connect(global.window_group,'child-removed',()=>this._queueHintRestack());
            this._connect(global.display,'grab-op-begin',(_d,w,op)=>this._grabBegin(w,op));
            this._connect(global.display,'grab-op-end',(_d,w)=>this._grabEnd(w));
            this._connect(global.display,'window-entered-monitor',(_d,_m,w)=>{this._monitorChanged(w);if(this._focusRoot()===w)this._queueHintRestack();});
            this._connect(global.display,'workareas-changed',()=>{this._workareasChanged();this._queueHintRestack();});
            this._connect(global.workspace_manager,'active-workspace-changed',()=>{this._updatePanel();this._updateHint();const ws=global.workspace_manager.get_active_workspace();this._later(120,()=>{if(global.workspace_manager.get_active_workspace()===ws)this._reconcileWorkspace(ws);});});
            this._connect(global.workspace_manager,'workspace-removed',()=>this._prune());
            this._connect(Main.overview,'showing',()=>this._hint.hide());
            this._connect(Main.overview,'hidden',()=>this._updateHint());
            this._connect(Main.overview,'window-drag-begin',(_o,w)=>this._overviewDragBegin(w));
            this._connect(Main.overview,'window-drag-cancelled',(_o,w)=>this._overviewDragEnd(w,true));
            this._connect(Main.overview,'window-drag-end',(_o,w)=>this._overviewDragEnd(w,false));
            this._connect(Main.sessionMode,'updated',()=>this._updateHint());
            this._connect(this._settings,'changed',(_s,key)=>this._settingChanged(key));
            const actions=[()=>this._settings.set_boolean('auto-tiling',!this._enabled()),()=>this._toggleFloating(global.display.focus_window),()=>this._swapDirection(-1,0),()=>this._swapDirection(1,0),()=>this._swapDirection(0,-1),()=>this._swapDirection(0,1)];
            KEYS.forEach((key,i)=>{Main.wm.addKeybinding(key,this._settings,Meta.KeyBindingFlags.NONE,Shell.ActionMode.NORMAL,actions[i]);this._keys.push(key);});
            // One initial pass, separately for each actual workspace. Stable sequence = opening order.
            const windows=global.get_window_actors().map(a=>a.meta_window).filter(Boolean).sort((a,b)=>a.get_stable_sequence()-b.get_stable_sequence());
            for(const w of windows)this._watch(w,true);
            this._focusChanged();
        } catch(e) {this.disable();throw e;}
    }
    disable() {
        this._alive = false;

        // A failure in one cleanup step must not leave the others registered.
        const cleanup = (label, fn) => {
            try {
                fn();
            } catch (error) {
                console.error(`[Tilero] cleanup ${label}`, error);
            }
        };
        for (const id of this._sources ?? [])
            cleanup('source', () => GLib.Source.remove(id));
        this._sources?.clear();
        this._flushId = 0;
        this._pulseId = 0;
        this._hintRestackId = 0;

        for (const key of this._keys ?? [])
            cleanup('keybinding', () => Main.wm.removeKeybinding(key));
        for (const [object, id] of this._signals ?? [])
            cleanup('signal', () => object.disconnect(id));
        for (const record of this._records?.values() ?? [])
            cleanup('window', () => this._disconnectRecord(record));
        for (const actor of [...(this._animations?.keys() ?? [])])
            cleanup('animation', () => this._stopAnimation(actor));
        cleanup('hint', () => this._hint?.destroy());
        cleanup('panel', () => this._panel?.destroy());
        cleanup('edge tiling', () => this._restoreNativeEdge());

        this._records?.clear();
        this._groups?.clear();
        this._dirty?.clear();
        this._paused?.clear();
        this._animations?.clear();
        this._signals = [];
        this._keys = [];
        this._hint = null;
        this._panel = null;
        this._icon = null;
        this._globalSwitch = null;
        this._workspaceSwitch = null;
        this._settings = null;
        this._tracker = null;
        this._primaryOnly = null;
        this._grab = null;
        this._overviewDrag = null;
        this._lastFocus = null;
    }
    _connect(o,s,fn,record=null){const id=o.connect(s,(...args)=>{if(!this._alive)return;try{fn(...args);}catch(e){console.error('[Tilero]',e);}});(record?record.signals:this._signals).push([o,id]);return id;}
    _later(ms,fn){if(this._alive===false)return 0;let id=0;const run=()=>{this._sources.delete(id);if(this._alive)try{fn();}catch(e){console.error('[Tilero]',e);}return GLib.SOURCE_REMOVE;};id=ms?GLib.timeout_add(GLib.PRIORITY_DEFAULT,ms,run):GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE,run);this._sources.add(id);return id;}
    _cancel(id){if(id&&this._sources.delete(id))GLib.Source.remove(id);}
    _disconnectRecord(r){this._clearTransferGuard(r);this._clearCancelledOverview(r);r.stateDirty=false;this._cancel(r.geometryId);r.geometryId=0;this._cancel(r.readyId);r.readyId=0;this._cancel(r.verifyId);r.verifyId=0;this._cancel(r.monitorId);r.monitorId=0;this._cancel(r.settleId);r.settleId=0;this._cancel(r.stateId);r.stateId=0;for(const [o,id] of r.signals)try{o.disconnect(id);}catch{}r.signals=[];}
    // Do not run Mutter edge snapping and our own drag/drop placement together.
    // Restore the original user value (including an unset/default value) when paused/disabled.
    _syncNativeEdge(){
        if(!this._enabled()){this._restoreNativeEdge();return;}
        if(this._nativeEdge)return;
        const settings=new Gio.Settings({schema_id:'org.gnome.mutter'});
        if(!settings.get_boolean('edge-tiling'))return;
        const previous=settings.get_user_value('edge-tiling');
        if(settings.set_boolean('edge-tiling',false))this._nativeEdge={settings,previous};
        else console.warn('[Tilero] Could not disable native edge tiling');
    }
    _restoreNativeEdge(){const saved=this._nativeEdge;this._nativeEdge=null;if(!saved)return;
        try{if(!saved.settings.get_boolean('edge-tiling')){if(saved.previous)saved.settings.set_value('edge-tiling',saved.previous);else saved.settings.reset('edge-tiling');}}catch(e){console.error('[Tilero] restore edge-tiling',e);}
    }
    _trace(event,r=null,extra={}){
        if(!this._settings?.get_boolean?.('debug-transfers'))return;
        try{const identify=x=>({id:x.w.get_stable_sequence?.(),app:x.w.get_wm_class?.(),owner:x.g?.m??null,actual:x.w.get_monitor(),mode:x.mode,max:x.w.is_maximized(),fullscreen:x.w.is_fullscreen(),minSize:x.w.get_min_size?.(),frame:rect(x.w.get_frame_rect())});
        console.log(`[Tilero] ${event} ${JSON.stringify({window:r?identify(r):null,...extra})}`);}catch(e){console.warn('[Tilero] diagnostics unavailable',e);}
    }
    _traceGroups(event,r,groups,extra={}){this._trace(event,r,{...extra,groups:groups.map(g=>({monitor:g.m,windows:g.items.map(x=>({id:x.w.get_stable_sequence?.(),app:x.w.get_wm_class?.(),actual:x.w.get_monitor(),max:x.w.is_maximized(),fullscreen:x.w.is_fullscreen(),frame:rect(x.w.get_frame_rect()),minSize:x.w.get_min_size?.()}))}))});}
    _enabled(){return this._settings.get_boolean('auto-tiling');}
    _active(ws){return this._enabled()&&ws&&!this._paused.has(ws);}
    _motion(){
        const settings=St.Settings.get();
        if(!this._settings.get_boolean('animate')||settings.enable_animations===false)return false;
        // ReducedMotion was introduced in GNOME 51. On 50, respect enable_animations alone.
        if(St.ReducedMotion!==undefined&&settings.reducedMotion===St.ReducedMotion.REDUCE)return false;
        return true;
    }
    _ids(w){return [...new Set([this._tracker.get_window_app(w)?.get_id(),w.get_gtk_application_id(),w.get_wm_class(),w.get_wm_class_instance()].filter(Boolean).map(s=>s.toLowerCase()))];}
    _ignored(w){const list=this._settings.get_strv('ignored-apps').map(x=>x.toLowerCase());return this._ids(w).some(x=>list.includes(x));}
    _normal(w){return w.get_window_type()===Meta.WindowType.NORMAL&&!w.get_transient_for()&&!w.is_attached_dialog()&&!w.is_override_redirect()&&!w.is_skip_taskbar();}
    _eligible(w){return this._normal(w)&&!w.is_on_all_workspaces()&&(this._special(w)||(w.allows_move()&&w.allows_resize()))&&!this._ignored(w)&&Boolean(w.get_workspace());}
    _special(w){return w.is_fullscreen()||w.is_maximized();}
    _order(ws){const n=global.display.get_n_monitors(),primary=global.display.get_primary_monitor();
        // GNOME's primary-only workspaces make secondary windows sticky; never migrate into those.
        const primaryOnly=this._primaryOnly??=new Gio.Settings({schema_id:'org.gnome.mutter'});
        if(n>1&&primaryOnly.get_boolean('workspaces-only-on-primary'))return [primary];
        return monitorOrder(Array.from({length:n},(_,index)=>({...rect(global.display.get_monitor_geometry(index)),index})),primary);
    }
    _group(ws,m,create=true){if(!ws)return null;let map=this._groups.get(ws);if(!map&&create){map=new Map();this._groups.set(ws,map);}let g=map?.get(m);if(!g&&create){g={ws,m,items:[],ratios:defaultRatios(),lastArea:null};map.set(m,g);}return g;}
    _area(g){return rect(g.ws.get_work_area_for_monitor(g.m));}
    _gaps(){return effectiveGaps(this._settings.get_int('outer-gap'),this._settings.get_int('inner-gap'),this._settings.get_int('hint-width'),this._settings.get_boolean?.('active-hint')??false);}
    _tiles(g,n=g.items.length){const {outer,inner}=this._gaps();return tiles(this._area(g),n,outer,inner,g.ratios);}
    _fits(r,t){try{const v=r.w.get_min_size?.();if(Array.isArray(v)){const [ok,w,h]=v.length===3?v:[true,...v];if(ok&&(w>t.width||h>t.height))return false;}}catch{}return true;}
    _canUse(g,items){if(items.length>LIMIT)return false;const ts=this._tiles(g,items.length);return items.every((r,i)=>this._fits(r,ts[i]));}
    _insertion(g,r){const items=[...g.items,r];if(this._canUse(g,items))return items;
        // In a 3-tile layout only slot 1 is full-height (full-width in portrait).
        // Try the other choices for the half before refusing the newcomer.
        if(items.length===3){for(const i of [0,2]){const proposed=[...items];[proposed[i],proposed[1]]=[proposed[1],proposed[i]];if(this._canUse(g,proposed))return proposed;}}
        return null;}
    _clearPlacement(r){this._cancel(r.geometryId);r.geometryId=0;r.geometryRepairs=[];this._cancel(r.verifyId);r.verifyId=0;this._cancel(r.monitorId);r.monitorId=0;r.target=null;}
    _watch(w,existing){if(!w||this._records.has(w))return;
        const r={w,workspace:w.get_workspace(),lastMonitor:w.get_monitor(),pendingMonitor:null,signals:[],g:null,mode:'pending',saved:null,target:null,readyId:0,verifyId:0,monitorId:0,settleId:0,stateId:0,stateDirty:false,cancelledOverview:null};this._records.set(w,r);
        this._connect(w,'unmanaged',()=>this._forget(r),r);
        this._connect(w,'workspace-changed',()=>this._workspaceChanged(r),r);
        for(const s of ['notify::minimized','notify::fullscreen','notify::maximized-horizontally','notify::maximized-vertically'])this._connect(w,s,()=>this._queueState(r),r);
        for(const s of ['position-changed','size-changed'])this._connect(w,s,()=>{this._queueGeometryCheck(r);if(this._focusRoot()===w)this._updateHint();else if(this._isPopup(w))this._queueHintRestack();},r);
        for(const s of ['notify::window-type','notify::skip-taskbar','notify::wm-class','notify::on-all-workspaces','notify::transient-for'])this._connect(w,s,()=>this._queueState(r),r);
        if(existing){this._admit(r);return;}
        // Waiting for the mapped actor avoids classifying an unfinished transient as a normal window.
        let attempts=0;const wait=()=>{if(!this._records.has(w)||r.mode!=='pending')return;const actor=w.get_compositor_private();
            if(actor&&actor.mapped){r.readyId=this._later(80,()=>this._admit(r));if(this._isPopup(w))this._queueHintRestack();}
            else if(++attempts<25)r.readyId=this._later(40,wait);
            else this._admit(r);};r.readyId=this._later(40,wait);
    }
    _admit(r){r.readyId=0;if(r.mode!=='pending')return;const w=r.w;r.workspace=w.get_workspace();
        if(!this._eligible(w)){r.mode='excluded';this._queueHintRestack();return;}
        if(w.minimized){r.mode='minimized';return;}
        if(!this._active(w.get_workspace())){r.mode='inactive';return;}
        // Real fullscreen (F11/video) remains native. A newly mapped window
        // restored in maximized state is instead a normal candidate for tiling.
        if(w.is_fullscreen()){r.mode='special';this._trace('admit-fullscreen',r);return;}
        if(w.is_maximized()||w.get_maximize_flags?.()){
            r.admitAttempts=(r.admitAttempts??0)+1;
            if(r.admitAttempts>3){r.mode='special';this._trace('admit-unmaximize-failed',r);return;}
            this._trace('admit-unmaximize',r,{attempt:r.admitAttempts});w.unmaximize();
            r.readyId=this._later(120,()=>this._admit(r));return;
        }
        this._allocate(r);}
    _allocate(r,preferred=null,index=null){const ws=r.w.get_workspace();r.workspace=ws;if(!this._active(ws)||!this._eligible(r.w)||r.w.minimized||this._special(r.w))return false;
        const order=this._order(ws);let list=candidates(order,m=>this._group(ws,m,false)?.items.length??0);
        if(preferred!==null&&order.includes(preferred))list=[preferred,...list.filter(m=>m!==preferred)];
        for(const m of list){const g=this._group(ws,m);const pos=m===preferred&&index!==null?Math.min(index,g.items.length):g.items.length;let items=[...g.items];items.splice(pos,0,r);if(!this._canUse(g,items)){if(index!==null)continue;items=this._insertion(g,r);if(!items)continue;}
            g.items=items;r.g=g;r.mode='tiled';r.saved=null;r.lastMonitor=m;this._trace('allocate',r);this._mark(g);return true;}
        r.mode='floating';r.saved=null;this._trace('allocate-floating',r,{reason:'no-compatible-tile'});return false;
    }
    _detach(r,mode){this._cancel(r.geometryId);r.geometryId=0;r.geometryRepairs=[];if(mode!=='closed')this._trace('detach',r,{nextMode:mode});const g=r.g;if(g){const i=g.items.indexOf(r);if(i>=0)g.items.splice(i,1);r.g=null;r.target=null;this._mark(g);}this._cancel(r.verifyId);r.verifyId=0;this._cancel(r.monitorId);r.monitorId=0;r.mode=mode;}
    _forget(r){
        const drag=this._overviewDrag;
        if(drag?.r===r){this._overviewDrag=null;this._cancel(drag.id);this._cancel(drag.fallbackId);drag.id=0;drag.fallbackId=0;for(const g of drag.deferred)this._mark(g);}
        this._clearTransferGuard(r);this._detach(r,'closed');this._disconnectRecord(r);
        const actor=r.w.get_compositor_private?.();if(actor&&this._animations?.has(actor))this._stopAnimation(actor);
        this._records.delete(r.w);if(this._grab?.r===r)this._releaseGrab(this._grab);if(this._lastFocus===r.w)this._lastFocus=null;this._updateHint();
    }
    _mark(g){if(!g)return;this._dirty.add(g);if(!this._flushId)this._flushId=this._later(0,()=>{this._flushId=0;const groups=[...this._dirty];this._dirty.clear();for(const group of groups){try{this._layout(group);}catch(e){console.error('[Tilero] layout',e);}}this._updateHint();});}
    _workareasChanged(){
        // Dynamic workspace creation/removal also emits workareas-changed. Do not
        // reapply unrelated layouts unless their actual usable rectangle changed.
        for(const map of this._groups.values())for(const g of map.values())
            if(g.items.length&&g.m>=0&&g.m<global.display.get_n_monitors()&&(!g.lastArea||!sameRect(g.lastArea,this._area(g))))this._mark(g);
    }
    _layout(g){if(this._groups.get(g.ws)?.get(g.m)!==g||!this._active(g.ws)||g.m<0||g.m>=global.display.get_n_monitors()||!g.items.length)return;
        if(g.items.some(item=>item.transferGuard?.phase==='observing'))return;
        if(this._overviewDrag?.r.g?.ws===g.ws){this._overviewDrag.deferred.add(g);return;}
        if(this._grab?.r.g?.ws===g.ws){this._grab.deferred.add(g);return;}
        g.lastArea=this._area(g);const expected=this._tiles(g);this._traceGroups('layout-plan',null,[g],{tiles:expected});let invalid=false;
        for(const [i,r] of [...g.items].entries()){
            if(r.w.get_workspace()!==g.ws){this._workspaceChanged(r);invalid=true;continue;}
            if(!this._eligible(r.w)||r.w.minimized||!this._fits(r,expected[i])){if(r.w.minimized)r.saved={ws:g.ws,m:g.m,index:i};this._detach(r,r.w.minimized?'minimized':this._eligible(r.w)?'floating':'excluded');invalid=true;}
        }
        if(invalid)return;
        for(const [i,r] of g.items.entries()){if(r.w.is_fullscreen()||r.w.is_maximized())continue;this._apply(r,expected[i]);}this._pulse(g.items.length);
    }
    _apply(r,t,retry=false,monitorPrepared=false){const w=r.w;
        if(!r.g||r.transferGuard?.phase==='observing'||this._overviewDrag?.r===r||w.is_fullscreen()||w.is_maximized())return;
        if(w.get_maximize_flags?.())w.unmaximize();
        const old=rect(w.get_frame_rect());
        if(!r.target||!sameRect(r.target,t,0))r.geometryRepairs=[];
        this._cancel(r.geometryId);r.geometryId=0;r.target=t;
        if(sameRect(old,t)&&w.get_monitor()===r.g.m)return;
        this._trace('apply',r,{target:t,retry});
        // Separate the monitor transition from the resize. Do not queue two
        // conflicting Wayland configure requests in the same call stack.
        if(!monitorPrepared&&w.get_monitor()!==r.g.m){
            const owner=r.g;this._cancel(r.verifyId);r.verifyId=0;
            this._trace('prepare-monitor',r,{destination:owner.m,retry});w.move_to_monitor(owner.m);
            r.verifyId=this._later(120,()=>{r.verifyId=0;
                if(r.g!==owner||r.target!==t||!this._active(owner.ws)||w.minimized||this._special(w))return;
                if(this._grab?.r.g?.ws===owner.ws){this._grab.deferred.add(owner);return;}
                this._apply(r,t,retry,true);});return;
        }
        w.move_resize_frame(true,t.x,t.y,t.width,t.height);
        this._cancel(r.verifyId);r.verifyId=this._later(500,()=>{r.verifyId=0;
            if(!r.g||r.target!==t||this._grab?.r===r||!this._active(r.g.ws)||this._special(w)||w.minimized)return;
            const actual=rect(w.get_frame_rect());
            if(!sameRect(actual,t,4)||w.get_monitor()!==r.g.m){
                this._trace('verify-mismatch',r,{target:t,retry});
                if(!retry){this._apply(r,t,true);return;}
                if(w.get_monitor()!==r.g.m){this._trace('monitor-repair-failed',r,{target:t});return;}
                // Only an actual size constraint is a reason to float; keep ownership
                // if the compositor refuses a position, rather than silently reallocating.
                if(actual.width>t.width+4||actual.height>t.height+4)this._detach(r,'floating');
            }else this._trace('verify-ok',r,{target:t});this._updateHint();});
        // A short compositor translation only for same-size moves. No scale or clone of live clients.
        if(this._motion()&&gActive(r.g)&&old.width===t.width&&old.height===t.height){const a=w.get_compositor_private();if(a&&sameRect(rect(w.get_frame_rect()),t,4)&&!a.get_transition('translation-x')&&!a.get_transition('translation-y')&&a.translation_x===0&&a.translation_y===0){
            a.translation_x=old.x-t.x;a.translation_y=old.y-t.y;this._animations.set(a,true);
            a.ease({translation_x:0,translation_y:0,duration:this._settings.get_int('animation-duration'),mode:Clutter.AnimationMode.EASE_OUT_QUAD,onStopped:()=>this._animations?.delete(a)});
        }}
        function gActive(g){return g?.ws===global.workspace_manager.get_active_workspace();}
    }
    _stopAnimation(a){try{a.remove_transition('translation-x');a.remove_transition('translation-y');a.translation_x=0;a.translation_y=0;}catch{}this._animations.delete(a);}
    // Clients can resize themselves after placement (e.g. Ptyxis adds a tab bar).
    // Coalesce frame notifications and restore the existing tile, not its ratios.
    _geometryCheckAllowed(r){
        const g=r.g,w=r.w;
        return Boolean(g&&r.mode==='tiled'&&r.target&&this._active(g.ws)&&!this._transferGuardActive(r)&&
            w.get_workspace()===g.ws&&w.get_monitor()===g.m&&!w.minimized&&
            !this._special(w)&&!w.get_maximize_flags?.()&&
            this._grab?.r.g?.ws!==g.ws&&this._overviewDrag?.r.g?.ws!==g.ws&&
            global.workspace_manager.get_active_workspace()===g.ws);
    }
    _queueGeometryCheck(r){
        if(!this._geometryCheckAllowed(r)||r.geometryId||r.verifyId)return;
        const owner=r.g,target=r.target;
        if(sameRect(rect(r.w.get_frame_rect()),target,1))return;
        r.geometryId=this._later(150,()=>{
            r.geometryId=0;
            if(r.g!==owner||r.target!==target||r.verifyId||!this._geometryCheckAllowed(r))return;
            const actual=rect(r.w.get_frame_rect());
            if(sameRect(actual,target,1))return;
            // Do not race a layout already queued or change a tile after it was replaced.
            const i=owner.items.indexOf(r);
            if(i<0||!sameRect(this._tiles(owner)[i],target,0)||this._dirty.has(owner))return;
            const now=GLib.get_monotonic_time();
            r.geometryRepairs=(r.geometryRepairs??[]).filter(at=>now-at<10000000);
            if(r.geometryRepairs.length>=3){
                this._trace('geometry-repair-limited',r,{target});return;
            }
            r.geometryRepairs.push(now);
            this._trace('geometry-drift',r,{target,actual});
            this._apply(r,target);
        });
    }
    _queueState(r){r.stateDirty=true;this._cancel(r.stateId);r.stateId=this._later(50,()=>{r.stateId=0;this._stateChanged(r);});}
    _flushDeferredState(r){
        if(this._alive===false||!r?.stateDirty||r.mode==='closed'||r.stateId)return;
        r.stateId=this._later(0,()=>{r.stateId=0;this._stateChanged(r);});
    }
    _stateChanged(r){if(r.mode==='pending'||r.mode==='closed')return;
        // Keep the latest state while Mutter/Shell is still settling a transfer.
        // Finalization and guard expiry call _flushDeferredState(), so an
        // fullscreen exit cannot be lost just because its notification fired early.
        if(this._grab?.r===r||this._overviewDrag?.r===r||r.transferGuard?.phase==='observing'||r.cancelledOverview){r.stateDirty=true;return;}
        r.stateDirty=false;const w=r.w;
        if(w.get_workspace()!== (r.g?.ws??r.workspace)){
            this._workspaceChanged(r);
            // _workspaceChanged may have started the observing phase. Do not
            // allocate or detach from this stale state callback; finalization
            // will flush the deferred state after the destination is known.
            if(r.transferGuard||this._grab?.r===r||this._overviewDrag?.r===r||r.cancelledOverview){r.stateDirty=true;return;}
        }
        if(!this._eligible(w)){if(r.g)this._detach(r,'excluded');else r.mode='excluded';this._updateHint();return;}
        if(w.minimized){if(r.g){r.saved={ws:r.g.ws,m:r.g.m,index:r.g.items.indexOf(r)};this._detach(r,'minimized');}this._updateHint();return;}
        if(this._special(w)){this._updateHint();return;}
        if(r.g){this._mark(r.g);}else if(r.mode==='minimized'||r.mode==='special'||r.mode==='excluded'||r.mode==='inactive'){
            const saved=r.saved,savedHere=saved?.ws===w.get_workspace();
            if(this._active(w.get_workspace())){
                // A special window has no saved tile slot. Prefer its last
                // confirmed monitor instead of letting automatic allocation
                // choose an unrelated, less-loaded monitor.
                const preferred=savedHere?saved.m:(r.lastMonitor??w.get_monitor());
                this._allocate(r,preferred,savedHere?saved.index??null:null);
            }
        }
        this._updateHint();
    }
    // A native transfer has an observing phase (membership is unchanged) and a
    // grace phase (late Mutter notifications cannot roll back the commit).
    _transferGuardActive(r){
        const guard=r.transferGuard;
        return Boolean(guard&&(guard.phase==='observing'||!guard.expiresAt||GLib.get_monotonic_time()<=guard.expiresAt));
    }
    _clearGrabSnapshots(grab){
        if(!grab)return;
        grab.operationBase=null;grab.committedSnapshot=null;grab.committedRecord=null;grab.committedGeneration=null;
        grab.operationRecord=null;
    }
    _clearTransferGuard(r,preserveGrab=false){
        const guard=r.transferGuard;if(!guard)return;
        const grab=guard.grab;r.transferGuard=null;
        for(const key of ['id','fallbackId','expiryId']){if(guard[key])this._cancel(guard[key]);guard[key]=0;}
        // A grab guard is the last owner of its rollback snapshots. Dropping
        // these references also lets the snapshots be collected at expiry.
        if(!preserveGrab)this._clearGrabSnapshots(grab);
        guard.grabSnapshot=null;guard.grabRecord=null;guard.grab=null;
        this._flushDeferredState(r);
    }
    _clearCancelledOverview(r){
        const cancelled=r.cancelledOverview;if(!cancelled)return;
        r.cancelledOverview=null;if(cancelled.expiryId)this._cancel(cancelled.expiryId);cancelled.expiryId=0;
        this._flushDeferredState(r);
    }
    _armGraceExpiry(guard){
        const r=guard.r;if(guard.phase!=='grace'||!guard.expiresAt)return;
        this._cancel(guard.expiryId);
        const delay=Math.max(0,Math.ceil((guard.expiresAt-GLib.get_monotonic_time())/1000));
        guard.expiryId=this._later(delay,()=>{guard.expiryId=0;if(r.transferGuard===guard&&guard.phase==='grace')this._expireTransferGuard(guard);});
    }
    _expireTransferGuard(guard){
        const r=guard.r;if(r.transferGuard!==guard)return;
        if(guard.kind==='overview'&&guard.cancelled){
            // Keep a short, timer-bounded cancellation tombstone after the
            // guard expires. Late Mutter notifications for the cancelled
            // destination must not be reinterpreted as a new native transfer.
            this._restoreGuardPosition(guard);
            this._clearCancelledOverview(r);
            const now=GLib.get_monotonic_time(),cancelled={r,originWs:guard.originWs,originM:guard.originM,
                expectedWs:guard.drag?.expectedWs??guard.originWs,expectedM:guard.drag?.expectedM??guard.originM,expiresAt:now+1100000,expiryId:0};
            r.cancelledOverview=cancelled;
            cancelled.expiryId=this._later(1100,()=>{cancelled.expiryId=0;if(r.cancelledOverview===cancelled)this._clearCancelledOverview(r);});
            this._clearTransferGuard(r);return;
        }
        const restored=this._restoreStaleGuardPosition(guard);
        this._clearTransferGuard(r);return restored;
    }
    _restoreStaleGuardPosition(guard){
        const r=guard.r;
        if(guard.staleWs!==undefined&&guard.staleM!==undefined&&
            r.w.get_workspace()===guard.staleWs&&r.w.get_monitor()===guard.staleM){this._restoreGuardPosition(guard);return true;}
        return false;
    }
    _nextOperationGeneration(){return this._operationGeneration=(this._operationGeneration??0)+1;}
    _setTransferGuard(r,kind,origin,ws,m,extra={}){
        const preserveGrab=extra.grab&&extra.grab===r.transferGuard?.grab;
        this._clearTransferGuard(r,preserveGrab);
        // Invalidate geometry and monitor callbacks belonging to the old target.
        this._clearPlacement(r);
        const originWs=extra.originWs??origin?.ws??ws;
        const originM=extra.originM??origin?.m??r.lastMonitor??m;
        const guard={kind,r,origin,originWs,originM,ws,m,phase:'grace',
            expiresAt:GLib.get_monotonic_time()+500000,
            changed:Boolean((origin&&(ws!==origin.ws||m!==origin.m))||(ws!==originWs||m!==originM)),
            monitorConfirmed:false,id:0,fallbackId:0,expiryId:0,generation:0,...extra};
        r.transferGuard=guard;this._nextOperationGeneration();
        if(guard.phase==='observing')this._armNativeGuard(guard);else this._armGraceExpiry(guard);
        return guard;
    }
    _armNativeGuard(guard){
        const r=guard.r;if(r.transferGuard!==guard||guard.phase!=='observing')return;
        this._cancel(guard.id);const generation=++guard.generation;
        guard.id=this._later(80,()=>{guard.id=0;if(r.transferGuard===guard&&guard.generation===generation)this._finishNativeGuard(guard);});
        // Events extend the quiet period, but never postpone finalization forever.
        if(!guard.fallbackId)guard.fallbackId=this._later(500,()=>{guard.fallbackId=0;if(r.transferGuard===guard&&guard.phase==='observing')this._finishNativeGuard(guard);});
    }
    _reobserve(r,guard,ws,m,event){
        const source=r.g,previousWs=guard.ws??source?.ws??r.workspace;
        const previousM=guard.m??source?.m??r.lastMonitor??r.w.get_monitor();
        const monitorConfirmed=m!==previousM;
        this._setTransferGuard(r,'native',source,ws,m,{phase:'observing',originWs:previousWs,originM:previousM,monitorConfirmed});
        return true;
    }
    _cancelledOverviewMatches(cancelled,ws,m){
        const originWs=cancelled.originWs,originM=cancelled.originM;
        if(ws===originWs&&m===originM)return true;
        const expectedWs=cancelled.expectedWs??cancelled.drag?.expectedWs??originWs;
        const expectedM=cancelled.expectedM??cancelled.drag?.expectedM??originM;
        if(ws===expectedWs&&m===expectedM)return true;
        // Mutter may report the workspace and monitor as separate notifications.
        return (ws===expectedWs&&m===originM&&expectedWs!==originWs)||
            (ws===originWs&&m===expectedM&&expectedM!==originM);
    }
    _handleTransferGuard(r,event='monitor'){
        if(r.restoringGuardPosition)return true;
        const cancelled=r.cancelledOverview;
        if(cancelled){
            if(cancelled.expiresAt&&GLib.get_monotonic_time()>cancelled.expiresAt){this._clearCancelledOverview(r);return false;}
            const w=r.w,ws=w.get_workspace(),m=w.get_monitor();
            if(!this._cancelledOverviewMatches(cancelled,ws,m)){
                this._clearCancelledOverview(r);this._clearTransferGuard(r);return false;
            }
            if(ws!==cancelled.originWs||m!==cancelled.originM)
                this._restoreGuardPosition({r,ws:cancelled.originWs,m:cancelled.originM});
            return true;
        }
        const guard=r.transferGuard;if(!guard)return false;
        const w=r.w,ws=w.get_workspace(),m=w.get_monitor();
        const originWs=guard.originWs??guard.origin?.ws,originM=guard.originM??guard.origin?.m??r.lastMonitor;
        if(guard.phase==='grace'&&guard.expiresAt&&GLib.get_monotonic_time()>guard.expiresAt){
            // Cancellation consumes a matching late event even when its timer
            // was delayed; a different destination returns to ambient handling.
            if(guard.kind==='overview'&&guard.cancelled){
                if(!this._cancelledOverviewMatches(guard,ws,m)){this._clearTransferGuard(r);return false;}
                this._expireTransferGuard(guard);return true;
            }
            return this._expireTransferGuard(guard);
        }
        if(guard.kind==='overview'&&guard.cancelled){
            if(ws!==originWs||m!==originM){
                // During the grace period every differing notification is
                // still part of the cancelled drag. Remember its destination
                // so the later tombstone can distinguish a new operation.
                if(guard.drag){guard.drag.expectedWs=ws;guard.drag.expectedM=m;}
                this._restoreGuardPosition(guard);
            }
            return true;
        }
        if(guard.kind==='placement'){
            if(ws!==guard.ws){this._clearTransferGuard(r);return false;}
            if(m!==guard.m)this._restoreGuardPosition(guard);
            return true;
        }
        if(guard.phase==='observing'){
            guard.ws=ws;guard.m=m;
            guard.changed||=Boolean((guard.origin&&(ws!==guard.origin.ws||m!==guard.origin.m))||(ws!==originWs||m!==originM));
            if(m!==originM)guard.monitorConfirmed=true;
            this._armNativeGuard(guard);return true;
        }
        // Matching placement notifications are expected. Keep the grace guard
        // until it expires so a following genuine destination is not ambient.
        if(ws===guard.ws&&m===guard.m)return true;
        // A workspace signal without a real workspace change is not a new
        // transfer. Defer repair until guard expiry: a monitor-first reverse
        // transfer may be followed by a real workspace notification.
        if(event==='workspace'&&ws===guard.ws&&guard.kind!=='overview'){
            if(m!==guard.m)this._deferOriginMonitorRestore(guard,ws,m);
            return true;
        }
        // A notification for the old origin can be stale, but it can also be
        // the first half of a genuine reverse transfer. Defer the decision so
        // the following workspace signal can reobserve the complete destination.
        const staleOrigin=r.g?(ws===guard.ws||ws===originWs):(ws===originWs&&guard.kind!=='overview');
        if(event==='monitor'&&m===originM&&staleOrigin){
            this._deferOriginMonitorRestore(guard,ws,m);return true;
        }
        if(guard.kind==='grab'&&guard.grab)return this._reopenGrab(guard);
        return this._reobserve(r,guard,ws,m,event);
    }
    _deferOriginMonitorRestore(guard,ws,m){
        // A reverse transfer may deliver its workspace notification after any
        // short debounce. Wait for either that notification or the bounded
        // guard expiry; expiry performs the restoration if the position is
        // still the stale origin.
        guard.staleWs=ws;guard.staleM=m;
    }
    _guardPlacement(item,origin){
        if(!item.g||this._grab?.r===item||this._overviewDrag?.r===item||item.transferGuard)return;
        this._setTransferGuard(item,'placement',origin,item.g.ws,item.g.m);
    }
    _restoreGuardPosition(guard){
        const r=guard.r,w=r.w;if(!guard.ws||guard.restoring||r.restoringGuardPosition)return;
        guard.restoring=true;r.restoringGuardPosition=true;
        try{
            if(w.get_workspace()!==guard.ws&&w.change_workspace)w.change_workspace(guard.ws);
            if(this._order(guard.ws).includes(guard.m)&&w.get_monitor()!==guard.m)w.move_to_monitor(guard.m);
        }finally{guard.restoring=false;r.restoringGuardPosition=false;}
    }
    _finishNativeGuard(guard){
        const r=guard.r;if(r.transferGuard!==guard||guard.phase!=='observing'||r.mode==='closed')return;
        const w=r.w,ws=w.get_workspace(),source=r.g,origin=guard.origin;
        // An explicit operation must invalidate an older observing session.
        if(source!==origin||!ws){this._clearTransferGuard(r);return;}
        const originWs=guard.originWs??origin?.ws??r.workspace;
        const originM=guard.originM??origin?.m??r.lastMonitor??w.get_monitor();
        const order=this._order(ws),actualM=w.get_monitor();
        let m=guard.monitorConfirmed?actualM:originM;
        if(!order.includes(m))m=order.includes(guard.m)?guard.m:order.includes(actualM)?actualM:order[0];
        if(!order.includes(m)){this._clearTransferGuard(r);return;}
        if(ws===originWs&&m===originM){
            this._clearTransferGuard(r);this._clearPlacement(r);
            r.workspace=ws;r.lastMonitor=m;
            if(origin){const index=origin.items.indexOf(r);if(guard.changed&&index>=0){origin.items.splice(index,1);origin.items.push(r);}this._mark(origin);}return;
        }
        const result=this._moveTo(r,ws,m,{force:true,origin:source,preserveGuard:true});
        if(result===false){this._clearTransferGuard(r);return;}
        const committedWs=r.g?.ws??ws,committedM=r.g?.m??m;
        r.lastMonitor=committedM;
        this._setTransferGuard(r,guard.kind,source,committedWs,committedM,{originWs,originM,monitorConfirmed:guard.monitorConfirmed});
    }
    // GNOME Overview uses Shell window-drag signals, not Meta grab operations.
    // Ownership stays unchanged while drag and destination notifications settle.
    _overviewDragBegin(w){
        if(this._overviewDrag)this._finishOverviewDrag(this._overviewDrag);
        const r=this._records.get(w);if(r){this._clearTransferGuard(r);this._clearCancelledOverview(r);}
        if(!r||r.mode==='pending'||r.mode==='closed'||!this._active(w.get_workspace()))return;
        const origin=r.g,originWs=origin?.ws??r.workspace??w.get_workspace();
        const originM=origin?.m??r.lastMonitor??w.get_monitor();
        this._clearPlacement(r);
        this._overviewDrag={r,origin,originWs,originM,deferred:new Set(),id:0,fallbackId:0,cancelled:false,ended:false,finalized:false,generation:0,expectedWs:w.get_workspace(),expectedM:w.get_monitor()};
        this._trace('overview-drag-begin',r);
    }
    _overviewDragEnd(w,cancelled){
        const drag=this._overviewDrag;if(!drag||drag.r.w!==w)return;
        drag.cancelled||=cancelled;drag.ended=true;
        drag.expectedWs=w.get_workspace();drag.expectedM=w.get_monitor();
        this._scheduleOverviewFinish(drag);
    }
    _scheduleOverviewFinish(drag){
        if(this._overviewDrag!==drag||!drag.ended||drag.finalized)return;
        this._cancel(drag.id);const generation=++drag.generation;
        drag.id=this._later(80,()=>{drag.id=0;if(this._overviewDrag===drag&&drag.generation===generation&&!drag.finalized)this._finishOverviewDrag(drag);});
        // Events extend the quiet period, but a bounded fallback always finishes.
        if(!drag.fallbackId)drag.fallbackId=this._later(500,()=>{drag.fallbackId=0;if(this._overviewDrag===drag&&!drag.finalized)this._finishOverviewDrag(drag);});
    }
    _finishOverviewDrag(drag){
        if(this._overviewDrag!==drag||drag.finalized)return;
        drag.finalized=true;this._overviewDrag=null;this._cancel(drag.id);this._cancel(drag.fallbackId);drag.id=0;drag.fallbackId=0;
        this._flushDeferredState(drag.r);
        const {r,origin}=drag,w=r.w;
        const originWs=drag.originWs??origin?.ws??r.workspace??w.get_workspace();
        const originM=drag.originM??origin?.m??r.lastMonitor??w.get_monitor();
        for(const g of drag.deferred)this._mark(g);
        if(origin&&(r.g!==origin||!this._active(origin.ws))){this._clearTransferGuard(r);return;}
        if(!origin&&r.g){this._clearTransferGuard(r);return;}
        const ws=w.get_workspace()??originWs,actualM=w.get_monitor(),order=this._order(ws);
        const m=order.includes(actualM)?actualM:order.includes(drag.expectedM)?drag.expectedM:order.includes(originM)?originM:order[0];
        this._trace(drag.cancelled?'overview-drag-cancelled':'overview-drop',r,{destination:m,workspace:ws?.index?.()});
        if(drag.cancelled){
            if(origin)this._mark(origin);
            const guard=this._setTransferGuard(r,'overview',origin,originWs,originM,{drag,cancelled:true,originWs,originM});
            this._restoreGuardPosition(guard);return;
        }
        if(!r.g){
            // Floating, inactive and special records have no group to move, but
            // their native workspace/monitor destination still must be tracked.
            r.workspace=ws;r.lastMonitor=m;
            if(r.mode==='floating'&&order.includes(m)&&w.get_monitor()!==m)w.move_to_monitor(m);
            this._setTransferGuard(r,'overview',null,ws,m,{drag,cancelled:false,originWs,originM});return;
        }
        const result=this._moveTo(r,ws,m,{force:true,origin,preserveGuard:true});
        if(result===false){this._mark(origin);this._clearTransferGuard(r);return;}
        const committedWs=r.g?.ws??ws,committedM=r.g?.m??m;r.lastMonitor=committedM;
        this._setTransferGuard(r,'overview',origin,committedWs,committedM,{drag,cancelled:false,originWs,originM});
    }
    // Hidden workspaces can reject native configure requests. On activation,
    // retry only groups with mismatched geometry, not every workspace on a timer.
    _reconcileWorkspace(ws){
        if(!this._active(ws))return;
        // Windows admitted or excluded while this workspace was in the background
        // become eligible now; allocate them before repairing existing groups.
        for(const r of this._records.values())
            if(r.w.get_workspace()===ws&&(r.mode==='inactive'||r.mode==='excluded'))this._allocate(r);
        for(const g of this._groups.get(ws)?.values()??[]){
            if(g.m<0||g.m>=global.display.get_n_monitors()||!g.items.length)continue;
            const expected=this._tiles(g);
            for(const [i,r] of g.items.entries()){
                if(r.w.minimized||this._special(r.w)||this._overviewDrag?.r===r||this._grab?.r===r||this._transferGuardActive(r))continue;
                if(r.w.get_monitor()!==g.m||!sameRect(rect(r.w.get_frame_rect()),expected[i])){
                    this._trace('workspace-geometry-repair',r,{target:expected[i]});this._mark(g);break;
                }
            }
        }
    }
    _moveTo(r,ws,m,{force=false,origin=null,preserveGuard=false}={}){
        if(!ws||r.mode==='closed')return false;
        const w=r.w,src=r.g,previous=src?.ws??r.workspace;
        if(!force&&ws===previous)return true;
        if(src&&src.ws===ws&&src.m===m){r.workspace=ws;r.lastMonitor=m;this._mark(src);return true;}
        if(src&&src.ws===ws)return this._transfer(r,m,null,{preserveGuard});
        const mode=r.mode;
        if(src){this._detach(r,'inactive');for(const item of src.items)this._guardPlacement(item,item.g);}
        r.workspace=ws;r.saved=null;r.lastMonitor=m;
        if(!this._eligible(w)){r.mode='excluded';this._updateHint();return true;}
        if(mode==='floating'){
            r.mode='floating';if(this._order(ws).includes(m)&&w.get_monitor()!==m)w.move_to_monitor(m);this._updateHint();return true;
        }
        if(w.minimized){r.mode='minimized';r.saved={ws,m,index:null};this._updateHint();return true;}
        if(!src&&mode!=='inactive'&&mode!=='minimized'){
            // Preserve special/excluded windows that had no tile before the move.
            r.mode=mode;if(mode==='special'&&this._order(ws).includes(m)&&w.get_monitor()!==m)w.move_to_monitor(m);this._updateHint();return true;
        }
        if(!this._active(ws)){r.mode='inactive';this._updateHint();return true;}
        // A user-directed move never searches another monitor or evicts a tile.
        if(this._order(ws).includes(m)){
            const dst=this._group(ws,m),items=[...dst.items,r];
            if(this._canUse(dst,items)){
                dst.items=items;r.g=dst;r.mode='tiled';r.lastMonitor=m;for(const item of dst.items)if(item!==r)this._guardPlacement(item,item.g);this._mark(dst);this._updateHint();return true;
            }
        }
        const dst=this._group(ws,m,false);if(dst)for(const item of dst.items)this._guardPlacement(item,item.g);
        r.mode='floating';r.lastMonitor=m;if(this._order(ws).includes(m)&&w.get_monitor()!==m)w.move_to_monitor(m);this._updateHint();return true;
    }
    _workspaceChanged(r,monitorOverride=null){
        if(r.mode==='closed')return;
        const w=r.w,ws=w.get_workspace(),src=r.g,previous=src?.ws??r.workspace;
        const drag=this._overviewDrag;
        if(drag?.r===r){drag.expectedWs=ws;drag.expectedM=w.get_monitor();if(drag.ended)this._scheduleOverviewFinish(drag);return;}
        const grab=this._grab;
        if(grab?.r===r){if(grab.ended)this._scheduleGrabFinish(grab);return;}
        if(this._handleTransferGuard(r,'workspace'))return;
        // A monitor-only notification can also carry a workspace-changed signal.
        if(!ws)return;
        if(ws===previous&&monitorOverride===null){r.pendingMonitor=null;return;}
        const actual=w.get_monitor();
        if(r.mode==='pending'){r.workspace=ws;r.lastMonitor=actual;r.pendingMonitor=null;return;}
        this._trace('workspace-change',r,{from:previous?.index?.(),to:ws.index?.()});
        const originM=src?.m??r.lastMonitor??actual;
        let monitor=monitorOverride??actual;
        const pending=r.pendingMonitor;
        const monitorConfirmed=monitorOverride!==null||actual!==originM||Boolean(pending&&pending.ws===previous&&pending.m===actual&&GLib.get_monotonic_time()-pending.at<=500000);
        if(!this._order(ws).includes(monitor))monitor=originM;
        this._cancel(r.monitorId);r.monitorId=0;r.pendingMonitor=null;
        // Do not detach or allocate yet: a following monitor notification may
        // confirm a different destination during this same native transfer.
        this._setTransferGuard(r,'native',src,ws,monitor,{phase:'observing',originWs:previous,originM,monitorConfirmed});
    }
    _monitorChanged(w){
        const r=this._records.get(w);if(!r)return;
        const drag=this._overviewDrag,m=w.get_monitor(),ws=w.get_workspace();
        if(drag?.r===r){drag.expectedM=m;if(drag.ended)this._scheduleOverviewFinish(drag);return;}
        const grab=this._grab;
        if(grab?.r===r){grab.monitor=m;if(grab.ended)this._scheduleGrabFinish(grab);return;}
        if(this._handleTransferGuard(r,'monitor'))return;
        // Remember a monitor-first notification for a following workspace signal.
        r.pendingMonitor={ws,m,at:GLib.get_monotonic_time()};
        if(!r?.g)return;
        // Outside an explicit transfer, an observed monitor is not ownership.
        this._trace('monitor-event',r);this._cancel(r.monitorId);const owner=r.g;
        r.monitorId=this._later(1100,()=>{r.monitorId=0;
            if(r.g!==owner||r.transferGuard||this._overviewDrag?.r===r||!this._active(owner.ws)||w.get_workspace()!==owner.ws)return;
            if(this._grab){this._grab.deferred.add(owner);return;}
            if(w.get_monitor()===owner.m)return;
            // Repair the physical position without altering group membership.
            if(this._special(w)){w.move_to_monitor(owner.m);}
            else this._mark(owner);
        });
    }
    _transfer(r,m,other,{preserveGuard=false}={}){const src=r.g;if(!preserveGuard){this._clearTransferGuard(r);this._clearCancelledOverview(r);}if(!src||!this._active(src.ws)||!this._order(src.ws).includes(m))return false;
        const dst=this._group(src.ws,m);
        if(dst===src){
            if(other&&other!==r){const a=src.items.indexOf(r),b=src.items.indexOf(other),proposed=[...src.items];
                if(a>=0&&b>=0){[proposed[a],proposed[b]]=[proposed[b],proposed[a]];if(this._canUse(src,proposed))src.items=proposed;}}
            this._mark(src);if(!preserveGuard)this._setTransferGuard(r,'native',src,src.ws,src.m);return true;
        }
        const si=src.items.indexOf(r);if(si<0)return false;
        this._traceGroups('transfer-before',r,[src,dst],{destination:m});
        const a=src.items.filter(item=>item!==r),b=this._insertion(dst,r);
        // An explicit monitor transfer is an insertion, not a swap. Never move an unrelated window back.
        this._clearPlacement(r);
        if(!b){
            this._traceGroups('transfer-rejected',r,[src,dst],{destination:m,reason:dst.items.length>=LIMIT?'full':'size-constraint',tiles:dst.items.length< LIMIT?this._tiles(dst,dst.items.length+1):[]});
            // Full/incompatible destination: honor the user's monitor choice as a floating window.
            this._detach(r,'floating');r.lastMonitor=m;
            if(r.w.get_monitor()!==m)r.w.move_to_monitor(m);
            for(const item of a)this._guardPlacement(item,item.g);
            if(!preserveGuard)this._setTransferGuard(r,'native',src,src.ws,m);
            return true;
        }
        for(const item of [...a,...b])this._clearPlacement(item);
        src.items=a;dst.items=b;r.g=dst;r.lastMonitor=dst.m;r.pendingMonitor=null;
        for(const item of [...a,...b])if(item!==r)this._guardPlacement(item,item.g);
        // Cross-monitor insertion means the destination must split, not keep a
        // native maximized window covering its new sibling. Fullscreen stays native.
        for(const item of dst.items){if(!item.w.is_fullscreen()&&(item.w.is_maximized()||item.w.get_maximize_flags?.()))item.w.unmaximize();}
        if(r.w.is_fullscreen()&&r.w.get_monitor()!==m)r.w.move_to_monitor(m);
        this._traceGroups('transfer-after',r,[src,dst]);
        this._mark(src);this._mark(dst);
        if(!preserveGuard)this._setTransferGuard(r,'native',src,dst.ws,dst.m);
        // A delayed native unmaximize/Wayland commit may arrive after the first layout.
        this._cancel(r.settleId);
        r.settleId=this._later(180,()=>{r.settleId=0;if(r.g===dst){this._mark(src);this._mark(dst);this._traceGroups('transfer-settled',r,[src,dst]);}});
        return true;
    }
    _captureGroups(){
        const snapshot=new Map();for(const map of this._groups.values())for(const g of map.values())snapshot.set(g,{items:[...g.items],ratios:{...(g.ratios??defaultRatios())}});return snapshot;
    }
    _captureRecord(r){return {g:r.g,mode:r.mode,workspace:r.workspace,saved:r.saved?{...r.saved}:null,lastMonitor:r.lastMonitor,pendingMonitor:r.pendingMonitor?{...r.pendingMonitor}:null};}
    _recordStateMatches(r,saved){
        if(!saved||this._records.get(r.w)!==r)return false;
        const same=(a,b)=>{
            a=a??null;b=b??null;if(a===b)return true;
            if(!a||!b||typeof a!=='object'||typeof b!=='object')return false;
            const keys=Object.keys(a);return keys.length===Object.keys(b).length&&keys.every(key=>a[key]===b[key]);
        };
        return r.g===saved.g&&r.mode===saved.mode&&r.workspace===saved.workspace&&
            r.lastMonitor===saved.lastMonitor&&same(r.saved,saved.saved)&&same(r.pendingMonitor,saved.pendingMonitor);
    }
    _groupsMatch(snapshot){
        const current=this._captureGroups();if(current.size!==snapshot.size)return false;
        for(const [g,state] of snapshot){
            const other=current.get(g);if(!other||other.items.length!==state.items.length)return false;
            const ratioKeys=Object.keys(state.ratios);
            if(ratioKeys.some(key=>other.ratios?.[key]!==state.ratios[key])||Object.keys(other.ratios??{}).length!==ratioKeys.length)return false;
            if(other.items.some((item,i)=>item!==state.items[i]))return false;
            // Never restore a record which has since been unmanaged or whose
            // ownership is inconsistent with the group being rolled back.
            if(other.items.some(item=>item.g!==g||this._records.get(item.w)!==item||item.mode==='closed'))return false;
        }
        return true;
    }
    _restoreGroups(snapshot){
        for(const map of this._groups.values())for(const g of map.values())if(!snapshot.has(g)){g.items=[];g.ratios=defaultRatios();}
        for(const [g,state] of snapshot){
            let map=this._groups.get(g.ws);if(!map){map=new Map();this._groups.set(g.ws,map);}map.set(g.m,g);
            g.items=[...state.items];g.ratios={...state.ratios};
        }
        for(const map of this._groups.values())for(const [m,g] of [...map])if(!snapshot.has(g)&&!g.items.length)map.delete(m);
    }
    _grabBegin(w,op){const r=this._records.get(w);if(!r?.g||!this._active(r.g.ws)){this._trace('grab-ignored',r??null,{op,reason:'not-tiled'});return;}
        this._clearTransferGuard(r);this._clearCancelledOverview(r);this._cancel(r.geometryId);r.geometryId=0;r.geometryRepairs=[];
        this._cancel(r.verifyId);r.verifyId=0;this._cancel(r.monitorId);r.monitorId=0;
        if(this._grab)this._releaseGrab(this._grab);
        this._grab={r,op,g:r.g,deferred:new Set(),monitor:w.get_monitor(),ended:false,finalized:false,id:0,fallbackId:0,generation:0};
        this._trace('grab-begin',r,{op});
    }
    _releaseGrab(grab){
        if(this._grab!==grab)return;
        this._grab=null;this._cancel(grab.id);this._cancel(grab.fallbackId);grab.id=0;grab.fallbackId=0;
        for(const g of grab.deferred)this._mark(g);this._flushDeferredState(grab.r);
    }
    _scheduleGrabFinish(grab){
        if(this._grab!==grab||!grab.ended||grab.finalized)return;
        this._cancel(grab.id);const generation=++grab.generation;
        grab.id=this._later(80,()=>{grab.id=0;if(this._grab===grab&&grab.generation===generation&&!grab.finalized)this._finishGrab(grab);});
        if(!grab.fallbackId)grab.fallbackId=this._later(500,()=>{grab.fallbackId=0;if(this._grab===grab&&!grab.finalized)this._finishGrab(grab);});
    }
    _grabEnd(w){const grab=this._grab;if(!grab||grab.r.w!==w||grab.finalized)return;
        const r=grab.r;grab.ended=true;grab.monitor=w.get_monitor();
        // Keep the grab guard until Mutter has completed native snap/maximize and
        // its workspace/monitor updates. Later events extend the same operation.
        this._scheduleGrabFinish(grab);
    }
    _setGrabGuard(grab,finalWs,finalM){
        const r=grab.r,origin=grab.g,ws=r.g?.ws??finalWs,m=r.g?.m??finalM;
        r.lastMonitor=m;
        this._setTransferGuard(r,'grab',origin,ws,m,{grab,committedGroup:r.g,originWs:origin.ws,originM:origin.m});
        grab.committedSnapshot=this._captureGroups();grab.committedRecord=this._captureRecord(r);grab.committedGeneration=this._operationGeneration??0;
    }
    _finishGrab(grab){
        if(this._grab!==grab||grab.finalized)return;
        const r=grab.r,w=r.w,origin=grab.g;
        // Capture the base immediately before this operation, not at grab
        // begin: unrelated changes made while the grab was active must survive
        // a later rollback of this operation.
        grab.operationBase=this._captureGroups();grab.operationRecord=this._captureRecord(r);
        this._releaseGrab(grab);grab.finalized=true;
        if(!r.g||r.g!==origin||!this._active(origin.ws)){this._flushDeferredState(r);return;}
        const [px,py]=global.get_pointer(),finalWs=w.get_workspace()??origin.ws,order=this._order(finalWs);
        let finalM=w.get_monitor();
        if(!order.includes(finalM))finalM=order.includes(grab.monitor)?grab.monitor:order.includes(origin.m)?origin.m:order[0];
        const pointerMoving=grab.op===Meta.GrabOp.MOVING||grab.op===Meta.GrabOp.MOVING_UNCONSTRAINED;
        const moving=pointerMoving||grab.op===Meta.GrabOp.KEYBOARD_MOVING;
        if(pointerMoving){
            const under=order.find(i=>contains(rect(global.display.get_monitor_geometry(i)),px,py));
            // Once Mutter confirms a workspace destination, its monitor wins even
            // for a workspace-only move. Pointer position is only a fallback.
            const confirmed=finalWs!==origin.ws&&order.includes(finalM);
            if(under!==undefined&&!confirmed)finalM=under;
        }
        const after=rect(w.get_frame_rect()),g=origin;
        this._trace('grab-end',r,{op:grab.op,pointer:[px,py],destination:finalM,workspace:finalWs?.index?.(),moving,geometry:order.map(i=>({monitor:i,...rect(global.display.get_monitor_geometry(i))}))});
        if(finalWs!==origin.ws){
            const result=this._moveTo(r,finalWs,finalM,{force:true,origin,preserveGuard:true});
            if(result!==false)this._setGrabGuard(grab,finalWs,finalM);else this._mark(origin);
            return;
        }
        // Do this before the maximize check: even a maximized drop must leave its old group.
        if(moving&&finalM!==g.m&&order.includes(finalM)){
            const result=this._transfer(r,finalM,null,{preserveGuard:true});
            if(result){this._setGrabGuard(grab,finalWs,finalM);return;}
        }
        if(this._special(w)){this._mark(g);this._setGrabGuard(grab,finalWs,finalM);return;}
        if(moving){const rs=this._tiles(g);let j=rs.findIndex(t=>contains(t,px,py));
            if(j<0||!pointerMoving)j=rs.findIndex(t=>contains(t,after.x+after.width/2,after.y+after.height/2));
            const result=this._transfer(r,g.m,g.items[j],{preserveGuard:true});
            if(result)this._setGrabGuard(grab,finalWs,finalM);else this._mark(g);
        }else{
            const proposed=resizedRatios(this._area(g),this._tiles(g),g.items.indexOf(r),after,this._gaps().outer,this._gaps().inner,g.ratios);
            const old=g.ratios;g.ratios=proposed;if(!this._canUse(g,g.items))g.ratios=old;this._mark(g);this._setGrabGuard(grab,finalWs,finalM);
        }
    }
    _reopenGrab(guard){
        const grab=guard.grab,r=guard.r;
        const base=grab?.operationBase,committed=grab?.committedSnapshot,saved=grab?.operationRecord,committedRecord=grab?.committedRecord,committedGeneration=grab?.committedGeneration;
        // Roll back only if the committed operation is still exactly the state
        // we captured. A floating, transferred or unmanaged sibling is a newer
        // user/compositor change and must never be resurrected by this guard.
        if(!grab||this._grab||r.g!==guard.committedGroup||!base||!committed||!saved||!committedRecord||
            committedGeneration!==(this._operationGeneration??0)||!this._recordStateMatches(r,committedRecord)||!this._groupsMatch(committed)){
            this._clearTransferGuard(r);return false;
        }
        this._clearTransferGuard(r,true);
        this._restoreGroups(base);
        r.g=saved.g;r.mode=saved.mode;r.workspace=saved.workspace;r.saved=saved.saved?{...saved.saved}:null;
        r.pendingMonitor=saved.pendingMonitor?{...saved.pendingMonitor}:null;
        r.lastMonitor=saved.lastMonitor??saved.g?.m??r.w.get_monitor();r.target=null;this._clearPlacement(r);
        grab.g=saved.g;grab.monitor=r.w.get_monitor();
        this._clearGrabSnapshots(grab);
        grab.finalized=false;grab.ended=true;grab.id=0;grab.fallbackId=0;grab.generation++;grab.deferred.clear();this._grab=grab;
        this._scheduleGrabFinish(grab);return true;
    }
    _swapDirection(dx,dy){const r=this._records.get(global.display.focus_window);if(!r?.g||!this._active(r.g.ws)||this._special(r.w))return;const g=r.g,j=directionalIndex(this._tiles(g),g.items.indexOf(r),dx,dy);if(j>=0){this._transfer(r,g.m,g.items[j]);return;}const dir=dx<0?Meta.DisplayDirection.LEFT:dx>0?Meta.DisplayDirection.RIGHT:dy<0?Meta.DisplayDirection.UP:Meta.DisplayDirection.DOWN;const m=global.display.get_monitor_neighbor_index(g.m,dir);if(m>=0)this._transfer(r,m,null);}
    _toggleFloating(w){const r=this._records.get(w);if(!r||!this._active(w.get_workspace())||!this._eligible(w)||this._special(w)||w.minimized)return;this._clearTransferGuard(r);this._clearCancelledOverview(r);if(r.g)this._detach(r,'floating');else this._allocate(r,w.get_monitor());this._updateHint();}
    _prune(){const live=new Set(Array.from({length:global.workspace_manager.n_workspaces},(_,i)=>global.workspace_manager.get_workspace_by_index(i)));for(const ws of this._groups.keys())if(!live.has(ws)){for(const g of this._groups.get(ws).values())this._dirty.delete(g);this._groups.delete(ws);}for(const ws of this._paused)if(!live.has(ws))this._paused.delete(ws);}
    _resume(ws=null){const all=[...this._records.values()].filter(r=>!ws||r.w.get_workspace()===ws).sort((a,b)=>a.w.get_stable_sequence()-b.w.get_stable_sequence());for(const r of all){if(r.g)this._mark(r.g);else if(r.mode==='inactive'||r.mode==='pending'||r.mode==='special'||r.mode==='excluded'){if(this._eligible(r.w)&&!r.w.minimized&&!this._special(r.w))this._allocate(r);}}}
    _settingChanged(k){if(k==='auto-tiling'){this._syncNativeEdge();if(this._enabled())this._resume();this._updatePanel();}
        else if(k==='ignored-apps'){for(const r of this._records.values()){if(this._ignored(r.w)){if(r.g)this._detach(r,'excluded');}else if(!r.g&&r.mode==='excluded')this._allocate(r);}}
        else if(['outer-gap','inner-gap','hint-width','active-hint'].includes(k))for(const m of this._groups.values())for(const g of m.values())this._mark(g);
        if(k==='animate'&&!this._motion()){this._cancel(this._pulseId);this._pulseId=0;this._setIcon(0);}
        this._updateHint();}
    _focusRoot(){let w=global.display.focus_window;const seen=new Set();while(w&&!seen.has(w)){seen.add(w);const p=w.get_transient_for();if(!p)break;w=p;}return w;}
    _focusChanged(){const w=this._focusRoot();if(w&&this._normal(w))this._lastFocus=w;this._updateHint();}
    _queueHintRestack() {
        if (this._hintRestackId || !this._alive)
            return;
        // Mutter may emit restacked before the actor stack has settled.
        this._hintRestackId = this._later(0, () => {
            this._hintRestackId = 0;
            this._updateHint();
        });
    }
    _isPopup(w) {
        const type = w.get_window_type();
        return w.is_override_redirect() || [
            Meta.WindowType.MENU, Meta.WindowType.DROPDOWN_MENU,
            Meta.WindowType.POPUP_MENU, Meta.WindowType.TOOLTIP,
            Meta.WindowType.COMBO,
        ].filter(t => t !== undefined).includes(type);
    }
    _stackHint(actor, frame) {
        // Keep the normal edge-overlapping hint; suppress its overlap with
        // mapped menus by lowering it under the owner while a popup crosses it.
        const overlaps = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x &&
            a.y < b.y + b.height && a.y + a.height > b.y;
        const popup = global.get_window_actors().some(other => {
            const w = other.meta_window;
            return other !== actor && other.mapped && w && this._isPopup(w) &&
                overlaps(frame, w.get_frame_rect());
        });
        const group = global.window_group;
        if (popup)
            group.set_child_below_sibling(this._hint, actor);
        else
            group.set_child_above_sibling(this._hint, actor);
    }
    _updateHint(){if(!this._hint)return;const w=this._focusRoot(),r=this._records.get(w);if(!w||!this._normal(w)||!this._active(w.get_workspace())||!this._settings.get_boolean('active-hint')||Main.overview.visible||Main.sessionMode.isLocked||w.minimized||w.is_fullscreen()||(!r?.g&&!this._settings.get_boolean('hint-floating'))||!w.showing_on_its_workspace()){this._hint.hide();return;}
        const a=w.get_compositor_private();if(!a||a.get_parent()!==global.window_group){this._hint.hide();return;}
        const t=w.get_frame_rect(),width=this._settings.get_int('hint-width'),radius=this._settings.get_int('hint-radius'),c=this._settings.get_string('hint-color');const color=/^#[0-9a-f]{6}$/i.test(c)?`border-color:${c};`:'';
        // Use Mutter's actual monitor, not the tile's assigned monitor: they
        // can temporarily differ during a grab or asynchronous Wayland resize.
        const monitor = w.get_monitor();
        const workspace = w.get_workspace();
        if (!workspace || monitor < 0 || monitor >= global.display.get_n_monitors()) {
            this._hint.hide();
            return;
        }
        const area = workspace.get_work_area_for_monitor(monitor);
        const h = area ? hintRect(t, width, area) : null;
        if (!h) {
            this._hint.hide();
            return;
        }
        this._hint.set_style(`border-width:${width}px;border-radius:${radius}px;${color}`);
        this._hint.set_position(h.x,h.y);
        this._hint.set_size(h.width,h.height);
        this._stackHint(a,h);
        this._hint.show();
    }
    _buildPanel(){this._panel=new PanelMenu.Button(0,'Tilero',false);this._icon=new St.Icon({style_class:'system-status-icon'});this._panel.add_child(this._icon);this._setIcon(0);
        this._globalSwitch=new PopupMenu.PopupSwitchMenuItem('Auto tiling',this._enabled());this._connect(this._globalSwitch,'toggled',(_o,v)=>this._settings.set_boolean('auto-tiling',v));this._panel.menu.addMenuItem(this._globalSwitch);
        this._workspaceSwitch=new PopupMenu.PopupSwitchMenuItem('Tile this workspace',true);this._connect(this._workspaceSwitch,'toggled',(_o,v)=>{const ws=global.workspace_manager.get_active_workspace();if(v){this._paused.delete(ws);this._resume(ws);}else this._paused.add(ws);this._updateHint();});this._panel.menu.addMenuItem(this._workspaceSwitch);
        this._panel.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());this._panel.menu.addAction('Toggle floating window',()=>this._toggleFloating(this._lastFocus));this._panel.menu.addAction('Ignore active application',()=>{const w=this._lastFocus;if(!w)return;const id=this._ids(w)[0];if(id){const list=this._settings.get_strv('ignored-apps');if(!list.includes(id))this._settings.set_strv('ignored-apps',[...list,id]);}});this._panel.menu.addAction('Settings',()=>this.openPreferences());const versionRow=new PopupMenu.PopupMenuItem(`Version ${this.metadata['version-name']}`,{reactive:false,can_focus:false});this._panel.menu.addMenuItem(versionRow);Main.panel.addToStatusArea(this.uuid,this._panel);this._updatePanel();}
    _setIcon(i){if(this._icon){this._icon.gicon=Gio.FileIcon.new(Gio.File.new_for_path(`${this.path}/icons/sweep-${i}-symbolic.svg`));}}
    _pulse(_count){if(!this._motion())return;this._cancel(this._pulseId);let frame=1;const next=()=>{if(!this._icon)return;this._setIcon(frame++);if(frame<=12)this._pulseId=this._later(38,next);else{this._pulseId=0;this._setIcon(0);}};next();}
    _updatePanel(){if(!this._panel)return;this._globalSwitch.setToggleState(this._enabled());this._workspaceSwitch.setToggleState(!this._paused.has(global.workspace_manager.get_active_workspace()));if(this._enabled())this._icon.remove_style_class_name('tilero-indicator-off');else this._icon.add_style_class_name('tilero-indicator-off');}
}
