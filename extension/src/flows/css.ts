// How the flow pages look (Work, Flows, one flow), from the design the person approved on 1 January 2027. Everything stands under `.fx`, so no other page of
// the cockpit sees it. Colour says state only; the lines between parts are one hairline everywhere.

export const FX_CSS = `
.fx { display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; height: 100%; color: var(--fg); font-size: 13px;
.fxp { flex: 1; min-height: 0; min-width: 0; display: flex; flex-direction: column; container: mw / inline-size; }
.live{display:flex;flex-direction:column;gap:12px;padding:12px;min-height:0;flex:1;overflow-y:auto;scrollbar-gutter:stable}
.live>*{flex:none}
.askg{display:flex;flex-direction:column;gap:14px}
.askg .dchoice{grid-template-columns:repeat(auto-fit,minmax(260px,1fr))!important}
.askg .dopt{align-content:center}
.whyd{margin:0}
.askg .whyd{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px 20px}
.askg dt{color:var(--tone)}
.whyd dd{margin:0;line-height:1.5}
.dopt.own .ol{grid-column:2/-1}
.dopt.own .pg-inp{background:var(--bg)}
.decision.slim{display:flex;flex-direction:row;align-items:center;gap:12px;padding:12px 18px}
.slim .mtx{flex:1;min-width:0}
.slim p{margin:0;line-height:1.6}
.slim .sub{margin-left:6px}
.board{background-color:var(--bg);border-radius:12px;padding:14px 8px 8px;background-image:radial-gradient(circle,color-mix(in srgb,var(--fg) 20%,transparent) .8px,transparent 1.1px);background-size:22px 22px}
.heads,.lane{display:grid;grid-template-columns:248px minmax(0,1fr);gap:8px;align-items:center;width:100%}
.hs{display:grid;grid-template-columns:repeat(11,minmax(0,1fr));text-align:center;font-size:11px;color:var(--dim)}
.hs span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hs .you{color:var(--queue-yellow)}
.lane{border:0;background:transparent;color:var(--fg);font:inherit;text-align:left;padding:0 0 0 12px;border-radius:10px;cursor:pointer;height:82px;box-sizing:border-box}
.heads{padding-left:12px;box-sizing:border-box;height:22px}
.lane:hover,.lane.sel{background:color-mix(in srgb,var(--fg) 4%,transparent)}
.lane.sel{box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--queue-blue) 60%,transparent)}
.lt{display:flex;flex-direction:column;min-width:0;gap:1px}
.lt .k{font-size:11px;color:var(--dim)}
.lt .t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:14px}
.lt .m{font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.trk{position:relative;height:82px;display:block;min-width:0}
.trk>i{position:absolute;display:block}
.w0,.w1,.w2{top:33px;height:2px;border-radius:2px;background:color-mix(in srgb,var(--fg) 15%,var(--bg))}
.w1{background:color-mix(in srgb,var(--queue-green) 75%,var(--bg))}
.w2{background:linear-gradient(90deg,var(--queue-blue) 50%,transparent 50%) 0 0/12px 2px}
.nn{top:34px;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:8px;display:grid!important;place-items:center;background:var(--s2);color:var(--muted)}
.nn.round{border-radius:50%}
.nn.done{color:var(--queue-green);background:color-mix(in srgb,var(--queue-green) 17%,var(--bg))}
.nn.now{width:42px;height:42px;margin:-21px 0 0 -21px;border-radius:12px;color:var(--tone);background:color-mix(in srgb,var(--tone) 24%,var(--bg));box-shadow:0 0 0 4px color-mix(in srgb,var(--tone) 12%,transparent)}
.nn.now.round{border-radius:50%}
.cap{position:absolute;top:60px;transform:translateX(-50%);white-space:nowrap;font-size:12px;line-height:16px;color:var(--tone);background:var(--bg);padding:0 6px;border-radius:4px}
.cap.l,.cap.r{transform:none}
.lane:hover .cap,.lane.sel .cap{background:color-mix(in srgb,var(--fg) 4%,var(--bg))}
.ch{display:flex;align-items:center;justify-content:space-between;min-height:30px;margin:0 0 4px}
.pg-tgl{--btn:var(--s3);--blue:var(--queue-blue);--panel:var(--bg);--lbl:var(--muted)}
/* the steps a person left out, what comes next, and blocks that cannot go here */
.nn.out{color:var(--muted)}
.nn.out::after{content:'';position:absolute;left:4px;right:4px;top:12px;height:2px;border-radius:2px;background:currentColor;transform:rotate(-45deg)}
.nxw{display:inline-flex;align-items:center;min-width:0}
.nxw+.nxw{margin-left:8px}
.nxl .frx{width:auto}
.fre{justify-content:flex-end;box-shadow:inset 0 1px 0 var(--hl)}
.nbp{padding:12px 20px 0}
.gh .lim{display:inline-flex;align-items:center;gap:8px}
.gh .lim .pg-inp{width:auto;min-height:28px;padding:2px 8px}
.pki:disabled{cursor:default;color:var(--muted)}
.pki:disabled:hover{background:transparent}
.pki[hidden],.pkg[hidden],.pkn[hidden]{display:none}
.imp{max-width:860px}
.imt{width:100%;min-height:260px;box-sizing:border-box;background:var(--bg);color:var(--fg);border:0;border-radius:8px;padding:12px;resize:vertical}
.gave{margin:8px 0 0;max-height:220px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;background:var(--bg);border-radius:8px;padding:10px 12px}
.rn{display:flex;align-items:center;gap:4px}
.rn .tc{flex:1;min-width:0}
@media (prefers-reduced-motion:no-preference){.w2{animation:fx-go .7s linear infinite}.tone-blue .nn.now{animation:fx-br 1.7s ease-in-out infinite alternate}.nn.pop{animation:fx-pp .38s ease-out}}
.gap{flex:1}
.m{color:var(--muted);font-size:12px}
.sub{color:var(--dim);line-height:1.5;margin:0}
.mono{font-size:12px}
.tt1{font-size:12px;color:var(--tone)}
.tt1 .tone-blue,.tt1 .tone-yellow{color:var(--tone)}
.vw{display:flex;gap:2px;margin-left:4px}
.vw button{border:0;background:transparent;color:var(--dim);font:inherit;padding:6px 12px;border-radius:6px;cursor:pointer}
.vw button:hover{background:var(--s1)}
.vw button.on{color:var(--fg);background:var(--s2)}
.ib{border:0;background:transparent;color:var(--dim);width:28px;height:28px;border-radius:6px;display:inline-grid;place-items:center;cursor:pointer;flex:none}
.ib:hover:not([disabled]),.ib:focus-visible{background:var(--s2);color:var(--fg);outline:none}
.ib[disabled]{color:color-mix(in srgb,var(--fg) 32%,var(--bg));cursor:default}
button:focus-visible,.nd:focus-visible,select:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid var(--queue-blue)!important;outline-offset:1px}
.live{flex:1}
.pill{background:color-mix(in srgb,var(--tone,var(--dim)) 14%,var(--bg))}
.askg{margin-top:2px}
.gr{padding:4px 0 8px}
.gr+.gr{margin-top:6px}
.gh{display:flex;align-items:center;justify-content:space-between;padding:0 8px 2px 4px}
.gn{display:flex;align-items:center;gap:10px;border:0;background:transparent;color:var(--fg);font:inherit;padding:6px 8px;border-radius:6px;cursor:pointer}
.gn:hover{background:var(--s1)}
.gn b{font-size:15px;font-weight:500}
.gn svg{color:var(--muted)}
.shut .gn svg{transform:rotate(-90deg)}
.lane{height:74px}
.trk{height:74px}
.board{padding:10px 8px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.ch{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:30px}
.ch h3{margin:0}
.nxr{display:flex;align-items:center;gap:12px;border:0;background:transparent;color:var(--fg);font:inherit;text-align:left;padding:7px 8px;margin:0 -8px;border-radius:6px}
button.nxr{cursor:pointer}
button.nxr:hover{background:var(--s1)}
.nxr .mono{width:58px;flex:none;color:var(--dim)}
.nxr .b{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.nxr .m{flex:none}
.card.nog{gap:2px}
.sg{display:flex;align-items:center;gap:8px;background:var(--bg);border-radius:12px;padding:10px 12px 10px 20px}
.sg .tx{flex:1;line-height:1.5}
.sg b{font-weight:500}
.cols{display:grid;grid-template-columns:minmax(0,1fr) 350px;gap:12px;align-items:start}
.fls{gap:0!important}
.fq{width:200px}
.bh{margin-top:18px;justify-content:flex-start}
.bulk{display:flex;align-items:center;gap:6px;font-size:13px}
.fr{display:flex;align-items:center;gap:8px;margin:0 -10px;padding:0 10px;border-radius:8px;background:var(--bg)}
.fr:hover{background:var(--s1)}
.fr.mk{background:color-mix(in srgb,var(--queue-blue) 9%,var(--bg))}
.fr.dragr{position:relative;z-index:3;box-shadow:0 8px 24px var(--vscode-widget-shadow)}
.ckb{width:16px;height:16px;border:0;border-radius:4px;box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--fg) 45%,var(--bg));background:transparent;color:transparent;display:grid;place-items:center;padding:0;flex:none;cursor:pointer}
.ckb.on{background:var(--queue-blue);color:var(--bg);box-shadow:none}
.ckb.lk0{box-shadow:none;color:var(--muted);cursor:default}
.fo{flex:1;min-width:0;display:grid;grid-template-columns:minmax(0,1fr) auto 128px;align-items:center;gap:18px;border:0;background:transparent;color:var(--fg);font:inherit;text-align:left;padding:11px 4px;cursor:pointer}
.ft{min-width:0;display:flex;flex-direction:column;gap:2px}
.ft b{font-weight:500;font-size:14px}
.ft>span{color:var(--muted);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fs{display:flex;flex-direction:column;gap:1px;align-items:flex-start;white-space:nowrap}
.tg0{width:34px;flex:none}
.cn{display:flex;align-items:center}
.cn i{width:22px;height:22px;border-radius:6px;background:var(--s2);color:var(--dim);display:grid;place-items:center;flex:none}
.cn i+i{margin-left:7px;position:relative}
.cn i+i:before{content:"";position:absolute;left:-7px;width:7px;top:10.5px;height:1.5px;background:color-mix(in srgb,var(--fg) 28%,var(--bg))}
.tgs{gap:4px}
.tgs h4{margin:12px 0 4px;font-size:12px;font-weight:400;color:var(--muted)}
.tgs h4:first-of-type{margin-top:0}
.tg{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:30px}
.tgl{display:flex;align-items:center;gap:2px;white-space:nowrap}
.tgo{border:0;background:transparent;color:var(--fg);font:inherit;font-size:13px;padding:3px 8px;border-radius:6px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.tgo:hover{background:var(--s2)}
.tgo.add{color:var(--dim)}
.tg>.m{padding-right:8px}
.tgw{display:flex;flex-wrap:wrap;gap:6px}
.on1{flex:1;min-height:0;display:flex;flex-direction:column}
.bar{display:flex;align-items:center;gap:12px;padding:6px 12px 8px;background:var(--bg);flex:none}
.crs{display:flex;align-items:center;gap:4px;min-width:0;flex:1}
.cr1{display:inline-flex;align-items:center;gap:4px;border:0;background:transparent;color:var(--dim);font:inherit;padding:5px 8px;border-radius:6px;cursor:pointer;white-space:nowrap}
.cr1:hover{background:var(--s2);color:var(--fg)}
.sl{color:var(--muted)}
.nmi,.nmb{font:inherit;font-size:16px;font-weight:500;color:var(--fg);background:transparent;border:0;border-radius:6px;padding:4px 8px;min-width:0;max-width:100%}
.nmi:hover{background:var(--s1)}
.nmi:focus{background:var(--s2)}
.bsc{display:inline-flex;align-items:center;gap:5px;color:var(--muted);font-size:12px}
.bt{display:flex;align-items:center;gap:6px;flex:none}
.onw{display:flex;align-items:center;gap:8px;margin-left:8px;min-width:62px;justify-content:flex-end}
.cv{flex:1;min-height:0;position:relative;overflow:hidden;touch-action:none;background:var(--bg) radial-gradient(circle,color-mix(in srgb,var(--fg) 18%,transparent) .8px,transparent 1.1px) 0 0/22px 22px;cursor:grab;user-select:none}
.cv.pan{cursor:grabbing}
.wd{position:absolute;left:0;top:0;transform-origin:0 0}
.ws{position:absolute;overflow:visible;pointer-events:none}
.wr{fill:none;stroke:color-mix(in srgb,var(--fg) 42%,var(--bg));stroke-width:1.6}
.wr.on{stroke:var(--queue-blue);stroke-width:2.2}
.wr.dim{stroke:color-mix(in srgb,var(--fg) 17%,var(--bg))}
.wr.again{stroke-dasharray:4 4}
.wr.fresh{stroke:var(--fg);stroke-dasharray:5 4}
.wr.stub{stroke-dasharray:2 4}
.hit{fill:none;stroke:transparent;stroke-width:16;pointer-events:stroke}
.bd{position:absolute;border-radius:16px;background:color-mix(in srgb,var(--fg) 4%,var(--bg));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--fg) 9%,var(--bg))}
.bd span{position:absolute;left:12px;top:-22px;display:flex;align-items:center;gap:6px;font-style:normal;font-size:12px;color:var(--muted);white-space:nowrap}
.nd{position:absolute;width:172px;height:62px;box-sizing:border-box;border-radius:12px;background:var(--s2);color:var(--fg);display:flex;align-items:center;gap:10px;padding:0 10px;cursor:pointer;box-shadow:0 1px 0 color-mix(in srgb,var(--fg) 7%,transparent)}
.nd:hover{background:var(--s3)}
.nd.sel{box-shadow:0 0 0 2px var(--queue-blue)}
.nd.drag{z-index:4;box-shadow:0 10px 28px var(--vscode-widget-shadow)}
.nd.aim{box-shadow:0 0 0 2px var(--queue-blue)}
.nd.g-Start{border-radius:31px 12px 12px 31px;padding-left:14px}
.nd.g-Flows{box-shadow:4px 4px 0 -1px var(--s1),4px 4px 0 0 color-mix(in srgb,var(--fg) 22%,var(--bg))}
.nd.g-Flows.sel{box-shadow:0 0 0 2px var(--queue-blue)}
.nd.off{background:var(--s1);color:var(--muted)}
.nd.off .nt b{text-decoration:line-through}
.nd.dim{background:var(--s1);color:var(--muted)}
.nd.dim .ni{background:transparent}
.nd.lit{box-shadow:0 0 0 1.5px color-mix(in srgb,var(--queue-blue) 70%,var(--bg))}
.nd.fresh{outline:1.5px dashed var(--fg);outline-offset:3px}
.ni{width:30px;height:30px;border-radius:8px;background:color-mix(in srgb,var(--fg) 9%,var(--bg));display:grid;place-items:center;flex:none;color:var(--dim)}
.g-Decide .ni{transform:rotate(0)}
.nt{display:flex;flex-direction:column;min-width:0;flex:1;align-items:flex-start}
.nt b{font-weight:500;font-size:13px;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.nb,.np{font:inherit;font-size:12px;line-height:1.4;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.np{border:0;background:transparent;padding:0 5px;margin:0 -5px;border-radius:4px;cursor:pointer;max-width:calc(100% + 10px)}
.np:hover{background:color-mix(in srgb,var(--fg) 14%,var(--bg));color:var(--fg)}
.po{position:absolute;right:-6px;width:12px;height:12px;margin-top:-6px;border-radius:50%;background:var(--bg);box-shadow:inset 0 0 0 2px color-mix(in srgb,var(--fg) 48%,var(--bg));cursor:crosshair;opacity:0}
.po:after{content:"";position:absolute;inset:-7px}
.nd:hover .po,.nd.sel .po{opacity:1}
.po:hover{box-shadow:inset 0 0 0 6px var(--queue-blue)}
.po[hidden]{display:none}
.nc,.nw,.nx{position:absolute;top:-9px;font-style:normal;font-size:11px;line-height:18px;border-radius:9px;min-width:18px;text-align:center;box-sizing:border-box;padding:0 6px}
.nc{right:-5px;background:var(--tone);color:var(--bg);font-weight:600}
.nw{left:10px;background:var(--fg);color:var(--bg)}
.nx{left:-7px;background:var(--tone);color:var(--bg);font-weight:600}
.pl{position:absolute;width:20px;height:20px;margin:-10px 0 0 -10px;border:0;border-radius:50%;background:var(--s2);color:var(--dim);display:grid;place-items:center;cursor:pointer;padding:0}
.pl:hover,.pl:focus-visible{background:var(--queue-blue);color:var(--bg)}
.pl:before{content:"";position:absolute;inset:-5px;border-radius:50%}
.wy{position:absolute;transform:translateY(-50%);font-size:11px;color:var(--dim);background:var(--bg);padding:0 4px;border-radius:4px;white-space:nowrap;pointer-events:none}
.wy.c{transform:translate(-50%,-50%)}
.bx{display:none;position:absolute;border-radius:4px;background:color-mix(in srgb,var(--queue-blue) 14%,transparent);box-shadow:inset 0 0 0 1px var(--queue-blue)}
.cz{position:absolute;left:12px;bottom:12px;display:flex;align-items:center;gap:2px;background:var(--s1);border-radius:8px;padding:3px;cursor:default}
.zn{font-size:12px;color:var(--dim);min-width:40px;text-align:center}
.dk{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);display:flex;align-items:center;gap:10px;background:var(--s1);border-radius:10px;padding:6px 8px 6px 14px;max-width:calc(100% - 420px);cursor:default;box-sizing:border-box;box-shadow:0 4px 16px var(--vscode-widget-shadow)}
.cv:has(.sd) .dk{left:190px;transform:none;max-width:calc(100% - 190px - 350px)}
.dt{white-space:nowrap;font-size:13px}
.dt b{font-weight:500}
.dk .tt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.dk .m{white-space:nowrap}
.dl2{display:flex;gap:4px;min-width:0;overflow-x:auto;scrollbar-width:none}
.dl2 .tt{display:none}
.tc{display:flex;align-items:center;gap:8px;border:0;background:var(--s2);color:var(--fg);font:inherit;font-size:13px;border-radius:6px;padding:4px 9px;cursor:pointer;min-width:0;flex:none}
.tc:hover{background:var(--s3)}
.tc.on{box-shadow:inset 0 0 0 1.5px var(--queue-blue)}
.sb .tc{background:transparent;width:100%;margin:0 -9px;box-sizing:content-box;text-align:left;padding:5px 9px}
.sb .tc:hover{background:var(--s2)}
.tc .mono{flex:none}
.tc .tt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pp{position:absolute;left:12px;top:12px;flex-direction:row!important;align-items:center;gap:10px!important;padding:8px 8px 8px 16px!important;cursor:default;max-width:calc(100% - 24px);box-sizing:border-box}
.pp .tx{line-height:1.45}
.pp b{font-weight:500}
.cv:has(.sd) .pp{max-width:calc(100% - 370px)}
.sd{position:absolute;right:12px;top:12px;bottom:12px;width:328px;background:var(--s1);border-radius:12px;display:flex;flex-direction:column;cursor:default;user-select:text;box-shadow:0 10px 32px var(--vscode-widget-shadow);overflow:hidden}
.sd header{display:flex;gap:8px;padding:16px 10px 12px 18px}
.sd header .tx{flex:1;min-width:0}
.sd h2{margin:2px 0;font-size:19px;font-weight:400}
.sd header p{margin:0;color:var(--dim);line-height:1.5}
.sb{overflow-y:auto;padding:2px 18px 16px;display:flex;flex-direction:column;gap:20px;flex:1;scrollbar-gutter:stable}
.ss{display:flex;flex-direction:column;gap:6px}
.ss h3{margin:0 0 2px}
.pe{margin-top:auto;padding-top:4px;margin-left:-10px}
.pe:has(.primary){margin-left:0}
.ff{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:32px}
.ff>span{color:var(--dim);flex:none}
.ff .pg-inp{width:170px;flex:0 1 170px;min-width:0}
.sd .pg-inp,.fq,.pk .pg-inp{background-color:var(--s2);box-sizing:border-box;height:30px}
select.pg-inp{appearance:none;padding-right:24px;background-image:linear-gradient(45deg,transparent 50%,var(--dim) 50%),linear-gradient(135deg,var(--dim) 50%,transparent 50%);background-size:5px 5px;background-position:calc(100% - 13px) 52%,calc(100% - 8px) 52%;background-repeat:no-repeat;cursor:pointer}
select.pg-inp option{background:var(--bg);color:var(--fg)}
.ifs{display:flex;flex-direction:column;gap:10px}
.ifr{display:grid;grid-template-columns:26px 1.35fr 1fr 28px;gap:6px;align-items:center}
.ifr>:nth-child(4){grid-column:2/4;grid-row:2}
.ifr>:nth-child(5){grid-row:2}
.ifs .row-actions{margin-left:32px}
.tgp{display:flex;flex-wrap:wrap;gap:4px}
.tgk{border:0;background:transparent;padding:3px;border-radius:999px;cursor:pointer}
.tgk .pill{display:block;background:transparent;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--tone,var(--dim)) 45%,var(--bg))}
.tgk:hover .pill{background:var(--s2)}
.tgk.on .pill{background:color-mix(in srgb,var(--tone,var(--fg)) 24%,var(--bg));box-shadow:inset 0 0 0 1.5px var(--tone,var(--dim))}
.bl{display:flex;gap:10px;align-items:baseline;margin:0;line-height:1.5}
.bl .dot{transform:translateY(-1px)}
.rn{display:flex;align-items:center;gap:10px;min-height:28px}
.rn .mono{width:58px}
.rn .b{flex:1}
.lkn svg{vertical-align:-1px;margin-right:4px}
.pb{padding:12px 14px!important}
.em{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;cursor:default}
.em h2{margin:0;font-size:22px;font-weight:300}
.emg{display:grid;grid-template-columns:repeat(2,280px);gap:8px}
.emb{display:flex;gap:12px;align-items:center;border:0;background:var(--s2);color:var(--fg);font:inherit;text-align:left;border-radius:12px;padding:12px 14px;cursor:pointer}
.emb:hover{background:var(--s3)}
.emb b,.pki b{display:block;font-weight:500}
.emb span span,.pki span span{color:var(--muted);font-size:12px;line-height:1.4;display:block}
.em .act{display:inline-flex;gap:8px;align-items:center}
.pk{position:fixed;width:320px;max-height:430px;z-index:30;padding:8px!important;gap:6px;box-sizing:border-box;box-shadow:0 12px 36px var(--vscode-widget-shadow)!important;background:var(--s1)!important}
.pkl{overflow-y:auto;min-height:0;max-height:376px}
.pki{display:flex;gap:10px;align-items:center;width:100%;border:0;background:transparent;color:var(--fg);font:inherit;text-align:left;padding:6px 8px;border-radius:8px;cursor:pointer}
.pki:hover,.pki.on{background:var(--s2)}
.pki.on{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--queue-blue) 60%,var(--bg))}
.pki .ni{width:28px;height:28px}
.pki>span{min-width:0}
.pk .mlbl{padding:8px 8px 3px!important}
.cm{position:fixed;z-index:31;min-width:210px;background:var(--s1)!important;max-height:calc(100vh - 20px);overflow-y:auto}
.cm .mi{font-size:13px}
.cm .mi:hover:not([disabled]),.cm .mi:focus-visible{background:var(--s2)}
.cm .mi>span:first-child{white-space:pre}
.cm .mi[disabled]{color:color-mix(in srgb,var(--fg) 58%,var(--bg))}
.tst{position:fixed;left:50%;bottom:64px;transform:translateX(-50%);z-index:40;display:flex;align-items:center;gap:10px;background:var(--fg);color:var(--bg);border-radius:8px;padding:7px 8px 7px 16px;min-height:28px;box-shadow:0 8px 24px var(--vscode-widget-shadow)}
.tst .act{background:color-mix(in srgb,var(--bg) 16%,var(--fg));color:var(--bg)}
.tst .act:hover{background:color-mix(in srgb,var(--bg) 28%,var(--fg))!important}
&{--hl:color-mix(in srgb,var(--fg) 9%,var(--bg))}
.live{gap:0;padding:0 24px 32px;align-items:center}
.live>*{width:100%;max-width:1800px;box-sizing:border-box}
.ph{display:flex;align-items:center;gap:32px;padding:20px 0 4px}
.ph>div:first-child{flex:1}
.ph h2{margin:0;font-size:24px;line-height:32px;font-weight:300}
.ph p{margin:0;color:var(--dim);line-height:20px}
.sm{display:flex}
.sm>span{display:flex;align-items:baseline;gap:8px;padding:0 20px;color:var(--dim);font-size:13px}
.sm>span+span{box-shadow:inset 1px 0 0 var(--hl)}
.sm>span:last-child{padding-right:0}
.sm b{font-size:20px;font-weight:300;color:var(--fg)}
.sh{display:flex;align-items:center;gap:12px;min-height:32px;margin:24px 0 8px;font-size:15px;font-weight:500;color:var(--fg)}
.sh h3{margin:0;font:inherit}
.sh,.sh h3,.tgs h4,.wk .ch h3{text-transform:none;letter-spacing:0}
.sh .m{font-weight:400}
.sh .act{font-size:12px}
.decision{margin-bottom:8px}
.seg2{display:flex;background:var(--s1);border-radius:6px;padding:2px}
.seg2 button{border:0;background:transparent;color:var(--dim);font:inherit;font-size:12px;border-radius:5px;padding:3px 10px;cursor:pointer}
.seg2 button.on{background:var(--s3);color:var(--fg)}
.gr,.fls,.tgs{background:var(--bg);border-radius:12px;box-shadow:0 0 0 1px var(--hl);padding:0;margin:0 0 16px}
.gr+.gr{margin-top:0}
.gh{display:flex;align-items:center;justify-content:flex-start;gap:12px;height:48px;padding:0 12px 0 8px;position:sticky;top:0;z-index:2;background:var(--s1);border-radius:12px 12px 0 0;box-shadow:inset 0 -1px 0 var(--hl)}
.shut .gh{border-radius:12px;box-shadow:none}
.gn{padding:6px 8px}
.gs{display:flex;gap:16px;margin-left:8px;flex:1;min-width:0}
.gs>span,.fs>span:not(.m){display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--tone);white-space:nowrap}
.gs .tone-grey{color:var(--dim)}
.gs .tone-grey .dot{background:transparent;box-shadow:inset 0 0 0 1.5px var(--dim)}
.heads,.lane{display:grid;grid-template-columns:280px minmax(0,1fr) 88px 60px;gap:0 12px;padding:0 20px;align-items:center;box-sizing:border-box;width:100%}
.heads{height:36px;font-size:12px;color:var(--muted);box-shadow:inset 0 -1px 0 var(--hl)}
.hs{position:relative;display:block;height:16px}
.hs>span{position:absolute;transform:translateX(-50%);white-space:nowrap;line-height:16px;overflow:visible}
.qty{text-align:right;color:var(--dim);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
.lane .qty{align-self:start;margin-top:20px;line-height:18px}
.lane{height:72px;border-radius:0;box-shadow:inset 0 -1px 0 var(--hl)}
.ls .lane:last-child{box-shadow:none;border-radius:0 0 12px 12px}
.ls:has(+.nxl) .lane:last-child{border-radius:0;box-shadow:inset 0 -1px 0 var(--hl)}
.lane:hover{background:var(--s1)}
.lt{gap:4px}
.lt .t{line-height:20px}
.lt .m{display:flex;gap:0;font-size:12px;line-height:16px;color:var(--muted)}
.lt .m .mono{font-size:12px;color:var(--dim)}
.lt .m>span{flex:none}
.lt .m>span:last-child{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.lt .m>span+span:before{content:"";display:inline-block;width:3px;height:3px;border-radius:50%;background:var(--muted);margin:0 7px;vertical-align:middle}
.trk{height:72px}
.w0,.w1,.w2{top:28px;height:2px}
.w0{background:color-mix(in srgb,var(--fg) 12%,var(--bg))}
.nn{top:29px;width:24px;height:24px;margin:-12px 0 0 -12px;border-radius:7px;background:var(--bg);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--fg) 16%,var(--bg));color:var(--muted)}
.nn.done{box-shadow:none;background:color-mix(in srgb,var(--queue-green) 15%,var(--bg))}
.nn.now{width:36px;height:36px;margin:-18px 0 0 -18px;border-radius:10px;box-shadow:0 0 0 4px color-mix(in srgb,var(--tone) 12%,var(--bg))}
.lane:hover .nn:not(.done):not(.now){background:var(--s1)}
.cap{top:52px;background:none;padding:0;line-height:16px}
.lane:hover .cap{background:none}
.nxl{display:flex;align-items:center;gap:8px;min-height:44px;padding:0 20px;font-size:12px;color:var(--muted)}
.nxl>span:first-child{width:44px}
.nxt{display:flex;align-items:center;gap:8px;border:0;background:transparent;color:var(--fg);font:inherit;font-size:13px;border-radius:6px;padding:5px 8px;cursor:pointer;min-width:0}
.nxt:hover{background:var(--s2)}
.nxt .mono{color:var(--dim)}
.nxt .tt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.nxt+.nxt{margin-left:8px}
.wk .two{gap:16px}
.wk .card{padding:0;gap:0;box-shadow:0 0 0 1px var(--hl)}
.wk .card .ch{height:44px;padding:0 20px;box-shadow:inset 0 -1px 0 var(--hl);background:var(--s1);border-radius:12px 12px 0 0}
.wk .card .ch h3{font-size:13px;font-weight:500}
.wk .nxr{margin:0;padding:0 12px 0 20px;min-height:56px;border-radius:0}
.wk .nxr>.m{padding-right:8px}
.wk .nxr+.nxr{box-shadow:inset 0 1px 0 var(--hl)}
.nxr .b .m{display:block;margin-top:2px}
.nb0{padding:20px!important}
.sg{margin-top:16px;border-radius:12px;box-shadow:0 0 0 1px var(--hl)}
.cols{gap:24px;grid-template-columns:minmax(0,1fr) 380px}
.hm .sh{margin-top:20px}
.fr{margin:0;padding:0 8px 0 20px;border-radius:0;gap:12px;min-height:60px}
.fr+.fr{box-shadow:inset 0 1px 0 var(--hl)}
.fr.fh{min-height:36px;background:var(--s1);border-radius:12px 12px 0 0;font-size:12px;color:var(--muted)}
.fr.fh .fo{padding:0 4px;cursor:default;color:inherit}
.fr.fh .cn{display:block}
.fls>.fr:last-child{border-radius:0 0 12px 12px}
.fo{grid-template-columns:minmax(0,1fr) 348px 116px 104px;gap:20px;padding:10px 4px}
.fs{gap:3px}
.lr{white-space:nowrap}
.tg0{width:34px;text-align:center}
.cn i{width:22px;height:22px}
.tgs{padding:0}
.tgs>div{padding:12px 20px 14px}
.tgs>div+div{box-shadow:inset 0 1px 0 var(--hl)}
.tgs h4,.tgs h4:first-of-type{margin:0 0 6px}
.tg{min-height:32px}
.tgl{margin-right:-8px;gap:0}
.tgn{display:inline-flex;align-items:center}
.tg>.tgo{margin-right:-8px}
.tg>.m{padding-right:0}
.bar{box-shadow:inset 0 -1px 0 var(--hl);height:48px;padding:0 16px;box-sizing:border-box}
.bt .ud{display:flex}
.bt>.ud+.act{margin-left:6px}
.vw{margin-left:0;padding-left:12px;box-shadow:inset 1px 0 0 var(--hl)}
.sd{box-shadow:0 0 0 1px var(--hl),0 10px 32px var(--vscode-widget-shadow)}
.sd header{box-shadow:inset 0 -1px 0 var(--hl);padding:16px 10px 14px 20px}
.sb{gap:0;padding:0 20px}
.sb>*{padding:14px 0}
.sb>*+*{box-shadow:inset 0 1px 0 var(--hl)}
.sb>.pe{margin:auto -20px 0;padding:10px;position:sticky;bottom:0;background:var(--s1)}
.sb>.pe:has(.primary){padding:12px 20px}
.sb>.pb{margin-top:14px;padding:12px 14px!important}
.sb>.sub{box-shadow:none}
.ss h3{font-size:12px;text-transform:none;letter-spacing:0;color:var(--muted)}
.cz,.dk{box-shadow:0 0 0 1px var(--hl),0 4px 16px var(--vscode-widget-shadow)}
@container mw (max-width:1180px){.cols{grid-template-columns:minmax(0,1fr) 300px;gap:16px}.live{padding:0 16px 24px}.fo{grid-template-columns:minmax(0,1fr) 108px 96px;gap:14px}.cn,.fr.fh .cn{display:none}.lim,.crd{display:none}.hs>span{font-size:11px}.heads,.lane{grid-template-columns:220px minmax(0,1fr) 76px}.nxt .pill{display:none}}
@container mw (min-width:1181px) and (max-width:1500px){.fo{grid-template-columns:minmax(0,1fr) 108px 96px}.fr:not(.fh) .cn,.fr.fh .cn{display:none}.hs>span{font-size:11px}}
@container mw (max-width:900px){.cols,.two{grid-template-columns:minmax(0,1fr)}.heads{display:none}.lane{display:block;height:auto;padding:12px 16px 4px}.lane .qty{display:none}.sm{display:none}.askg .whyd{grid-template-columns:minmax(0,1fr)}.emg{grid-template-columns:280px}.dk{left:12px;right:12px;bottom:56px;transform:none;max-width:none;justify-content:space-between}.cv:has(.sd) .dk{display:none}.bar{gap:4px}.lim>span{display:none}.sd{width:min(328px,calc(100% - 24px))}.bsc{display:none}}
@container mw (max-width:680px){.bt .ud{display:none}.fo{grid-template-columns:minmax(0,1fr)}.fs,.lr,.gs .tone-grey,.gh .bsc,.fr.fh .fo>:nth-child(3){display:none}.nxt:nth-of-type(n+2){display:none}.sh .m{display:none}.brand{display:none}.nxr .m{display:none}.nn:not(.now) svg{display:none}.nn:not(.now){width:16px;height:16px;margin:-8px 0 0 -8px}}
.wy{background:none;padding:0}
.wy.c{background:var(--bg);padding:0 6px}
.tgo.add span{opacity:0}
.tg:hover .tgo.add span,.tgo.add:focus-visible span{opacity:1}
.sg{color:var(--dim)}
.sg b{color:var(--fg)}
.ifr>:nth-child(5){grid-column:4}
.tgo.add span{display:none}
.tg:hover .tgo.add span,.tgo.add:focus-visible span{display:inline}
.cv:has(.sd) .wd{transition:none}
.cv.mv :is(.pl,.wy,.wr.stub,.hit){visibility:hidden}
.live:has(>.imp){padding-top:24px}
.imp>.sub{margin:0 0 10px}
.imp .imt{background:var(--s2)}
.card.imp{width:min(860px,100%);box-sizing:border-box;margin:0 auto;padding:20px}
.trk .cap.c{transform:translateX(-50%)}
.gh .lim .pg-inp{padding-right:24px}
.nxl.fre{justify-content:flex-end}
.nxl>.frx:first-child{width:auto;white-space:nowrap}
.tgl{flex-wrap:wrap;justify-content:flex-end}
}
/* the flow pages go to the edges: the canvas is the page */
.panes:has(> .focuspane > .fx) { padding: 0; }
.focuspane:has(> .fx) { scrollbar-gutter: auto; }
/* a question of J.O.B.S above a flow page: it takes its own room and the page below keeps its one scrollbar */
.focuspane:has(> .fx):has(> .askcard) { display: flex; flex-direction: column; overflow: hidden; }
.focuspane:has(> .askcard) > .fx { height: auto; }
.focuspane:has(> .fx) > .askcard { flex: none; box-sizing: border-box; max-height: 50%; overflow: auto; margin: 16px 34px 0 24px; }
.focuspane:has(> .fx) > .askcard .dq { font-size: 17px; line-height: 24px; }
/* what stands in the cockpit's own top bar, outside .fx */
.fxtabs { display: inline-flex; gap: 2px; margin: 0 6px 0 4px; padding-left: 10px; box-shadow: inset 1px 0 0 color-mix(in srgb, var(--fg) 12%, transparent); }
.fxtabs button, .fxb.act { min-height: 30px; padding: 4px 12px; border: 0; border-radius: 6px; background: none; color: var(--dim); font: inherit; cursor: pointer; white-space: nowrap; }
.fxtabs button:hover { color: var(--fg); background: var(--s1); }
.fxtabs button.on { background: var(--s2); color: var(--fg); }
.fxb.act { display: inline-flex; align-items: center; gap: 7px; color: var(--fg); background: var(--s2); }
.fxb.act.ghost { background: none; }
.fxb.act svg { flex: none; }
/* the bar in Flow has more in it: it gives way step by step, so that nothing is pushed out of an editor that stands beside a chat */
@media (min-width: 1321px) { .fxb.act:not(.ask) svg { display: none; } }
@media (max-width: 1320px) { .fxb.act > span { display: none; } .fxb.act { padding: 4px 9px; } }
@media (max-width: 1060px) { .tb-l:has(.fxtabs) ~ .tb-r [data-act="autonomous"], .tb-l:has(.fxtabs) .brand { display: none; } .tb-l:has(.fxtabs) ~ .tb-r .lamp > span { display: none; } }
@media (max-width: 860px) { .top:has(.fxtabs) .tb-box { display: none; } .tb-l:has(.fxtabs) ~ .tb-r { margin-left: auto; } }
@media (max-width: 680px) { .top:has(.fxtabs) { gap: 6px; padding: 8px; } .tb-l:has(.fxtabs) { gap: 4px; } .tb-l:has(.fxtabs) .segmode svg { display: none; } .tb-l:has(.fxtabs) .segmode button, .fxtabs button { padding: 4px 8px; } .fxtabs { margin: 0; padding-left: 6px; } }
@media (max-width: 460px) { .top:has(.fxtabs) { flex-wrap: wrap; } .tb-l:has(.fxtabs) { flex-wrap: wrap; row-gap: 6px; } }
@media (max-width: 560px) { .fxb.act.ghost, .tb-l:has(.fxtabs) ~ .tb-r .lamp.up { display: none; } }
@keyframes fx-go{to{background-position:12px 0}}
@keyframes fx-br{to{box-shadow:0 0 0 7px color-mix(in srgb,var(--tone) 5%,transparent)}}
@keyframes fx-pp{from{transform:scale(.55)}}
`;
