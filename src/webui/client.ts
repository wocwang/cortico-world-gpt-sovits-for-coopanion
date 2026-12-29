/**
 * 「语音」面板：推理档、运行时、权重、推理服务四行状态与操作，以及试听。
 * 「音色」面板（第二个）：自定义音色的新建/编辑/删除/切换，保存立即生效。
 * 数据经 `ctx.invoke` 走 World 的 `invoke(<panel>, …)`,每秒轮询一次状态。
 */
import type { WebUiClientBundle, WebUiPanel, WebUiPanelContext, WebUiSheet } from 'cortico/web/shared/client-panel.ts';
import { panelText } from '../i18n.ts';
import { BREEZE_MODEL_IDS, cloudProvider, isForeignCloudKey, isVolcengineV3Cluster, listedCloudProviders, resolveCloudProvider, VOLCENGINE_CLUSTERS } from '../cloud-providers.ts';
import { cloudListChrome, cloudManualSaveDisabled, cloudVoiceLabel, cloudVoicePage, filterCloudVoicesByKeyword, showManualVoiceEntry } from '../cloud-voice-view.ts';
import type { RvcProbe } from '../rvc-link.ts';
import type { FolderReport } from '../gptsovits-folder.ts';
import type { PanelState, UsageItem, UsageState } from '../world.ts';
import type { TrainerState } from '../trainer.ts';
import { VOICE_PRESETS, isPreset, presetFileLabel, presetLabel } from '../voices.ts';
import './style.css';

const MB = (n: number) => Math.round(n / 1048576);
/** 面板里显示体积：过 1 GB 用 GB，否则 MB。 */
const sizeText = (n: number) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(2)} GB` : `${Math.max(1, MB(n))} MB`);
const pct = (done: number, total: number) => (
  total ? `${Math.max(0, Math.min(100, Math.round((done / total) * 100)))}%` : `${MB(done)} MB`
);
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const baseName = (path: string) => path.split(/[\\/]/).pop() || path;
/** 推理模型的展示名。 */
const modelLabel = (v: string): string => (v === 'v5turbo' ? 'V5 turbo' : 'V2 Pro Plus');
/** 一次性回执（换音色自动对齐模型 / 保存了版本不一致的权重 / 拉到云端音色清单）。 */
const noticeText = (n: NonNullable<PanelState['notice']>, t: ReturnType<typeof panelText>): { text: string; bad: boolean } => {
  if (n.code === 'modelSwitched') return { text: t.modelSwitched(modelLabel(n.model)), bad: false };
  if (n.code === 'cloudVoicesPulled') return { text: t.cloudVoicesPulled(n.count, n.kept, n.total, n.keywordMode), bad: false };
  if (n.code === 'cloudVoiceSelected') return { text: t.cloudVoiceSelected(n.name), bad: false };
  return { text: t.weightsMismatch(modelLabel(n.want), modelLabel(n.current)), bad: true };
};

/** 云端就绪摘要 / 没就绪的原因；「语音」页与「音色」页共用同一份文案。 */
const cloudSummary = (s: PanelState, t: ReturnType<typeof panelText>): string => {
  const spec = resolveCloudProvider(s.cloud.provider, s.cloud.baseUrl);
  const where = spec.id === 'azure' ? `${s.cloud.region || '?'}.tts.speech.microsoft.com` : s.cloud.baseUrl;
  const why = spec.status === 'unsupported' ? t.cloudWhyUnsupported
    : spec.id === 'azure' && !s.cloud.region.trim() ? t.cloudWhyRegion
      : spec.showBaseUrl && !s.cloud.baseUrl.trim() ? t.cloudWhyBase
        : !s.cloud.voiceId.trim() ? t.cloudWhyVoice
          : !s.cloud.keySet ? t.cloudWhyKey
            : t.cloudKeyUnreadable;
  return s.cloud.ready ? t.cloudReadyNote(where, s.cloud.voiceId) : t.cloudNotReady(why);
};

/** 全局模型/运行时路径提示（「语音」页与「音色」页共用）。 */
const pathWarningsText = (s: PanelState, t: ReturnType<typeof panelText>): string => {
  const label = (target: PanelState['pathWarnings'][number]['target']): string => (
    target === 'runtimesRoot' ? t.pathTargetRuntimesRoot
      : target === 'modelsRoot' ? t.pathTargetModelsRoot
        : target === 'runtimeDir' ? t.pathTargetRuntimeDir
          : target === 'gsvCppDir' ? t.pathTargetGsvDir
            : t.pathTargetSoftvoiceDir
  );
  return `${t.pathWarnHeading}\n${t.pathWarnBody}\n${s.pathWarnings.map((w) => `· ${label(w.target)}：${w.path}`).join('\n')}`;
};

const makePathWarnBanner = (ui: WebUiPanelContext['ui']): HTMLElement => {
  const el = ui.h('div', 'gsv-detail gsv-warn');
  el.style.whiteSpace = 'pre-line';
  el.hidden = true;
  return el;
};

const voicePanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    const { ui } = ctx;
    const t = panelText(ctx.language);
    const zh = ctx.language === 'zh' || ctx.language === 'zh-Hant';
    const msg = ui.msgline();
    let state: PanelState | null = null;

    const call = async (method: string, args: unknown[] = []) => {
      msg.textContent = '';
      try {
        const next = await ctx.invoke<PanelState | { text: string; failed?: true }>(method, args);
        if (next && 'backend' in next) {
          render(next);
          if (next.notice) {
            const { text, bad } = noticeText(next.notice, t);
            msg.textContent = text;
            msg.classList.toggle('bad', bad);
            ui.toast(text);
          }
        } else if (next && 'text' in next) { msg.textContent = next.text; msg.classList.toggle('bad', !!next.failed); }
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    };

    // ---- L0：语音引擎（下拉；放在页首，新用户第一件事就是选本地还是云端）
    const engineSec = ui.section(t.engineTitle, t.engineHint);
    const engineSel = ui.select({
      onChange: (v) => {
        if (!v) return;
        if (v === 'none') void call('setEngine', ['none']);
        else if (v === 'local:gsv') void call('setEngine', ['local', { localBackend: 'gsv-cpp' }]);
        else if (v === 'local:softvoice') void call('setEngine', ['local', { localBackend: 'softvoice' }]);
        else void call('setEngine', [v, { localBackend: 'torch' }]);
      },
    });
    for (const [value, label] of [
      ['', t.engineChoose],
      ['none', t.engineNone],
      ['local', t.engineLocal],
      ['local:gsv', t.engineLocalGsv],
      ['local:softvoice', t.engineLocalSoftvoice],
      ['cloud', t.engineCloud],
    ] as const) {
      const option = ui.h('option', null, label);
      option.value = value;
      engineSel.append(option);
    }
    const engineRecommend = ui.h('div', 'gsv-recommend');
    const engineRecommendText = ui.h('span', 'gsv-recommend-text');
    const engineRecommendNever = ui.button(t.recommendNever, {
      size: 'sm',
      onClick: () => void call('setRecommendHints', [false]),
    });
    engineRecommend.append(engineRecommendText, engineRecommendNever);
    const engineUnset = ui.h('div', 'gsv-detail', t.engineUnset);
    const engineDisabled = ui.h('div', 'gsv-detail', t.engineDisabled);
    const engineCloudNote = ui.h('div', 'gsv-detail');
    const engineMismatch = ui.h('div', 'gsv-detail');
    const engineLangWarn = ui.h('div', 'gsv-detail');
    engineLangWarn.hidden = true;
    engineSec.append(engineSel, engineRecommend, engineUnset, engineDisabled, engineCloudNote, engineMismatch, engineLangWarn);

    /** 引擎推荐文案：先验阶段带上「正在收集实测 n/N…」，实测结果只改一次。 */
    const recommendText = (r: PanelState['recommend']): string => {
      const choice = r.choice === 'local' ? t.recommendLocal
        : r.choice === 'local-prebuffer' ? t.recommendLocalPrebuffer
          : r.choice === 'gsv' ? t.recommendGsv
            : r.choice === 'softvoice' ? t.recommendSoftvoice : t.recommendCloud;
      const reason = r.source === 'measured' && r.rtf !== null
        ? t.recommendMeasured(r.choice, r.rtf)
        : r.collecting ? t.recommendPrior(r.prior, r.samples, r.needed) : t.recommendPriorIdle(r.prior);
      const sep = ctx.language === 'zh' || ctx.language === 'zh-Hant' ? '：' : ': ';
      return `${t.recommendLabel}${sep}${choice} · ${reason} ${t.recommendManual}`;
    };

    // ---- 状态四行
    const status = ui.section(t.panel, t.panelHint);
    const row = (name: string, parent: HTMLElement = status) => {
      const el = ui.h('div', 'gsv-row');
      const label = ui.h('span', 'gsv-name', name);
      const pill = ui.h('span', 'gsv-pill');
      const detail = ui.h('span', 'gsv-detail');
      const acts = ui.h('span', 'gsv-acts');
      el.append(label, pill, detail, acts);
      parent.append(el);
      return { pill, detail, acts };
    };
    const tierRow = row(t.tier), runtimeRow = row(t.runtime), weightsRow = row(t.weights), trainedRow = row(t.trained), serverRow = row(t.server);
    const torchDeviceRow = row(t.inferDevice);
    const torchDeviceSel = ui.select({ onChange: (v) => { void call('setTorchDevice', [v]); } });
    torchDeviceRow.acts.append(torchDeviceSel);
    let torchDeviceKey = '';
    let gsvDeviceKey = '';
    let sfDeviceKey = '';
    const statsRow = row(t.statsLabel);
    // 关闭流式输出：只在 PyTorch 本地后端暴露（localBox 只在非 gsv 时显示）。
    const streamRow = row(t.streamOffTitle);
    const streamCheck = ui.checkbox('', { onChange: (checked) => void call('setStreamingOff', [checked]) });
    streamRow.acts.append(streamCheck.el);
    streamRow.detail.textContent = t.streamOffHint;
    const installBtn = ui.button(t.install, { variant: 'primary', size: 'sm', onClick: () => void call('install') });
    const cancelBtn = ui.button(t.cancel, { size: 'sm', onClick: () => void call('cancel') });
    runtimeRow.acts.append(installBtn, cancelBtn);
    const startBtn = ui.button(t.start, { size: 'sm', onClick: () => void call('start') });
    const stopBtn = ui.button(t.stop, { size: 'sm', onClick: () => void call('stop') });
    serverRow.acts.append(startBtn, stopBtn);
    // 底部吸附条：重启引擎始终在页脚，滚动时不离开视野。
    let restartLock = 0;
    const restartBar = ui.actions();
    restartBar.classList.add('gsv-restartbar');
    restartBar.hidden = true;
    const restartNote = ui.h('span', 'gsv-restart-note');
    restartNote.hidden = true;
    const restartBtn = ui.button(t.restart, {
      size: 'sm',
      onClick: () => {
        if (restartBtn.disabled) return;
        restartBtn.disabled = true;
        restartLock = Date.now();
        void call('restart');
      },
    });
    restartBar.append(restartNote, restartBtn);
    const output = ui.h('pre', 'gsv-output');
    status.append(output);

    // ---- 已安装模型：手动统计（不跟每秒轮询），卸载前弹确认
    const models = ui.section(t.models, t.modelsHint);
    const modelList = ui.h('div');
    const modelFoot = ui.actions();
    const modelTotal = ui.h('span', 'gsv-detail', t.modelsScan);
    modelFoot.append(ui.button(t.modelsRefresh, { size: 'sm', onClick: () => void loadUsage(true) }), modelTotal);
    models.append(modelList, modelFoot);

    const labelOf = (item: UsageItem) => (item.kind === 'weights' ? t.weightsBase
      : item.kind === 'gsv' ? t.usageGsv
        : item.kind === 'gsv-partial' ? t.usageGsvPartial
          : item.kind === 'softvoice' ? t.usageSoftvoice
            : item.kind === 'softvoice-partial' ? t.usageSoftvoicePartial
              : item.kind === 'softvoice-portable' ? t.usageSoftvoicePortable
                : item.kind === 'softvoice-portable-partial' ? t.usageSoftvoicePortablePartial
              : item.kind === 'partial' ? t.runtimePartial
                : item.kind === 'stale' ? t.runtimeStale
                  : item.id === 'cuda' ? t.runtimeCuda
                    : item.id === 'rocm' ? t.runtimeRocm : t.runtimeCpu);

    const itemSize = (item: UsageItem) => `${item.estimated ? '≈' : ''}${sizeText(item.bytes)}`;

    const renderUsage = (u: UsageState) => {
      modelList.replaceChildren();
      const approx = u.items.some((item) => item.estimated) ? '≈' : '';
      modelTotal.textContent = u.items.length ? t.modelsCleanable(`${approx}${sizeText(u.total)}`) : t.modelsEmpty;
      for (const item of u.items) {
        const r = row(labelOf(item), modelList);
        const shared = item.kind === 'runtime';
        setPill(r.pill, shared ? t.sharedRuntime : t.ready, shared ? 'warn' : 'on');
        r.detail.textContent = item.dir;
        r.acts.append(
          ui.h('span', 'gsv-detail', itemSize(item)),
          ui.button(t.uninstall, { size: 'sm', onClick: () => void removeModel(item) }),
        );
      }
    };

    const loadUsage = async (refresh = false) => {
      modelTotal.textContent = t.modelsScan;
      try { renderUsage(await ctx.invoke<UsageState>('usage', refresh ? ['refresh'] : [])); }
      catch (err) { modelTotal.textContent = errText(err); }
    };

    const removeModel = async (item: UsageItem) => {
      const name = labelOf(item);
      if (!(await ui.confirm({ title: t.uninstall, body: t.uninstallConfirm(name, `${item.estimated ? '≈' : ''}${sizeText(item.bytes)}`) }))) return;
      try {
        const res = await ctx.invoke<{ usage: UsageState; removed: { id: string; bytes: number } }>('uninstall', [item.id]);
        msg.textContent = t.uninstalled(name, sizeText(res.removed.bytes));
        msg.classList.remove('bad');
        renderUsage(res.usage);
        void refresh();
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    };

    // ---- 试听
    const test = ui.section(t.test);
    const line = ui.input({});
    line.value = t.testText;
    const testActs = ui.actions();
    testActs.append(
      ui.button(t.test, { variant: 'primary', size: 'sm', onClick: () => void call('test', [line.value]) }),
      ui.button(t.hush, { size: 'sm', onClick: () => void call('hush') }),
    );
    const said = ui.h('span', 'gsv-detail');
    const queue = ui.h('span', 'gsv-detail');
    test.append(line, testActs, said, queue);

    // ---- 已有 GPT-SoVITS：只在选了「本地」之后才问；默认展开「选目录」
    const setup = ui.section(t.setupTitle, t.setupHint);
    const setupHead = setup.querySelector('h4');
    const setupDesc = setup.querySelector('.sectiondesc');
    const setupNow = ui.h('div', 'gsv-detail');
    const setupPick = ui.actions();
    setupPick.classList.add('gsv-setup-pick');
    const folderBtn = ui.button(t.setupByFolder, { size: 'sm', onClick: () => showSetup('own') });
    const serviceBtn = ui.button(t.setupByService, { size: 'sm', onClick: () => showSetup('remote') });
    const managedBtn = ui.button(t.setupManaged, { size: 'sm', onClick: () => { setupExpanded = false; void call('useManaged'); } });
    const collapseBtn = ui.button(t.setupCollapse, { size: 'sm', onClick: () => { setupExpanded = false; syncSetup(); } });
    setupPick.append(folderBtn, serviceBtn, managedBtn, collapseBtn);
    const setupBrief = ui.actions();
    setupBrief.append(ui.button(t.setupChange, { size: 'sm', onClick: () => { setupExpanded = true; syncSetup(); } }));
    setup.append(setupNow, setupPick, setupBrief);

    // 目录：点「选择目录」弹系统对话框 → 直接检测；手动输入路径收在次要入口里
    const folderBox = ui.h('div', 'gsv-cfg');
    const folderInput = ui.input({ placeholder: t.setupFolderPh, onInput: () => resetReport() });
    folderInput.readOnly = true;
    const manualNote = ui.h('div', 'gsv-detail', t.setupManualHint);
    manualNote.hidden = true;
    const folderActs = ui.actions();
    const applyBtn = ui.button(t.setupApply, { variant: 'primary', size: 'sm', onClick: () => void applyFolder() });
    applyBtn.disabled = true;
    folderActs.append(
      ui.button(t.setupPickDir, { variant: 'primary', size: 'sm', onClick: () => void pickDirectory() }),
      ui.button(t.setupCheck, { size: 'sm', onClick: () => void checkFolder() }),
      ui.button(t.setupFind, { size: 'sm', onClick: () => void findFolder() }),
      applyBtn,
      ui.button(t.setupManual, {
        size: 'sm',
        onClick: () => {
          folderInput.readOnly = false;
          manualNote.hidden = false;
          folderInput.focus();
        },
      }),
    );
    const folderNote = ui.h('div', 'gsv-detail');
    const candidateList = ui.h('div', 'gsv-detail');
    const weightsList = ui.h('div');
    const refsList = ui.h('div');
    folderBox.append(folderInput, manualNote, folderActs, folderNote, candidateList, weightsList, refsList);

    // 服务：填地址后点「测试连接」才探一次，不自动扫端口。
    const serviceBox = ui.h('div', 'gsv-cfg');
    const serviceRemoteNote = ui.h('div', 'gsv-detail gsv-warn', t.setupRemoteOther);
    serviceRemoteNote.hidden = true;
    const serviceInput = ui.input({ placeholder: t.setupServicePh, onInput: (v) => { serviceRemoteNote.hidden = isLoopback(v) || !v.trim(); } });
    const serviceActs = ui.actions();
    serviceActs.append(ui.button(t.setupTest, { variant: 'primary', size: 'sm', onClick: () => { setupExpanded = false; void call('probeService', [serviceInput.value]); } }));
    serviceBox.append(serviceInput, serviceActs, serviceRemoteNote);

    setup.append(folderBox, serviceBox);

    let report: FolderReport | null = null;
    let pickedWeights: { gpt: string; sovits: string } | null = null;
    let pickedRef: string | null = null;
    let setupPrimed = false;
    let setupMode: 'own' | 'remote' = 'own';
    let setupExpanded = false;
    let setupReady = false;
    showSetup('own');

    /** 面板里同款的本机判定，只用来决定「跨机只提示」这句要不要出现。 */
    function isLoopback(url: string): boolean {
      try {
        const host = new URL(url.trim()).hostname.toLowerCase();
        return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
      } catch { return false; }
    }

    function showSetup(mode: 'own' | 'remote') {
      setupMode = mode;
      folderBtn.dataset.on = mode === 'own' ? '1' : '';
      serviceBtn.dataset.on = mode === 'remote' ? '1' : '';
      syncSetup();
    }

    /**
     * 已经配置好（自备目录校验通过 / 已有服务地址已填 / 托管运行时就绪）就只留一行摘要和「更换」；
     * 第一次配置或主动点「更换」时才铺开完整引导。
     */
    function syncSetup() {
      const collapsed = setupReady && !setupExpanded;
      folderBox.hidden = collapsed || setupMode !== 'own';
      serviceBox.hidden = collapsed || setupMode !== 'remote';
      setupPick.hidden = collapsed;
      setupBrief.hidden = !collapsed;
      collapseBtn.hidden = !(setupReady && setupExpanded);
      renderSetupHead(report);
    }

    /** 已识别出可用目录与权重后，顶部不再问「你已经装过…」，改成陈述式标题。 */
    function renderSetupHead(r: FolderReport | null) {
      const recognized = !!r && setupMode === 'own' && r.runtime.usable && r.weights.length > 0;
      const collapsed = setupReady && !setupExpanded;
      if (setupHead) setupHead.textContent = setupReady ? t.setupTitleDone : recognized ? t.setupTitleReady : t.setupTitle;
      if (setupDesc) setupDesc.textContent = collapsed ? t.setupHintDone : recognized ? t.setupHintReady : t.setupHint;
    }

    function resetReport() {
      report = null;
      pickedWeights = null;
      pickedRef = null;
      applyBtn.disabled = true;
      renderSetupHead(null);
      folderNote.textContent = '';
      folderNote.classList.remove('gsv-bad', 'gsv-warn');
      candidateList.replaceChildren();
      weightsList.replaceChildren();
      refsList.replaceChildren();
    }

    /** 目录不可用的原因按面板语言重写；`runtime.problem` 是服务端的中文兜底。 */
    function folderProblem(r: FolderReport): string {
      if (!r.runtime.hasApi) return t.setupNoApi;
      if (!r.runtime.python) return t.setupNoPython;
      if (!r.runtime.portable) return t.setupPortableMissing;
      return r.runtime.problem ?? r.problems[0] ?? t.folderUnusable;
    }

    function renderReport(r: FolderReport) {
      report = r;
      pickedWeights = null;
      pickedRef = null;
      applyBtn.disabled = !r.runtime.usable;
      renderSetupHead(r);
      folderNote.classList.remove('gsv-bad', 'gsv-warn');
      if (r.runtime.usable) {
        folderNote.textContent = t.setupReadyHint(r.root);
      } else {
        folderNote.textContent = folderProblem(r);
        folderNote.classList.add('gsv-bad');
      }
      weightsList.replaceChildren();
      refsList.replaceChildren();
      if (r.weights.length) {
        weightsList.append(ui.h('div', 'gsv-detail', t.setupWeights));
        for (const w of r.weights) {
          const line = ui.h('div', 'gsv-row');
          const pill = ui.h('span', 'gsv-pill', w.problem ? t.error : w.lang);
          pill.dataset.tone = w.problem ? 'bad' : 'on';
          const detail = ui.h('span', 'gsv-detail', `${baseName(w.gpt)} + ${baseName(w.sovits)}${w.problem ? ` · ${w.problem}` : ''}`);
          const acts = ui.h('span', 'gsv-acts');
          const use = ui.button(t.setupWeightsUse, {
            size: 'sm',
            onClick: () => {
              pickedWeights = { gpt: w.gpt, sovits: w.sovits };
              for (const el of weightsList.querySelectorAll('.gsv-row')) el.classList.toggle('gsv-picked', el === line);
            },
          });
          use.disabled = !!w.problem;
          acts.append(use);
          line.append(ui.h('span', 'gsv-name', w.lang), pill, detail, acts);
          weightsList.append(line);
        }
      } else if (r.runtime.usable) {
        weightsList.append(ui.h('div', 'gsv-detail', t.setupNoWeights));
      }
      if (r.refs.length) {
        refsList.append(ui.h('div', 'gsv-detail', t.setupRefs));
        for (const ref of r.refs) {
          const line = ui.h('div', 'gsv-row');
          const detail = ui.h('span', 'gsv-detail', `${baseName(ref.audio)}${ref.seconds ? ` · ${ref.seconds.toFixed(1)} s` : ''}${ref.text ? ` · ${ref.text}` : ''}`);
          const acts = ui.h('span', 'gsv-acts');
          acts.append(ui.button(t.setupRefUse, {
            size: 'sm',
            onClick: () => {
              pickedRef = ref.audio;
              for (const el of refsList.querySelectorAll('.gsv-row')) el.classList.toggle('gsv-picked', el === line);
            },
          }));
          line.append(ui.h('span', 'gsv-name', t.setupRefs), ui.h('span'), detail, acts);
          refsList.append(line);
        }
      } else if (r.runtime.usable) {
        refsList.append(ui.h('div', 'gsv-detail', t.setupNoRefs));
      }
    }

    /** 宿主原生目录选择器：取消、关闭或宿主不支持时静默返回，不改配置。 */
    async function pickDirectory(): Promise<void> {
      if (typeof ctx.pickPath !== 'function') return;
      try {
        const picked = await ctx.pickPath({ kind: 'directory', title: t.setupPickTitle, currentPath: folderInput.value.trim() || undefined });
        if (!picked) return;
        folderInput.value = picked;
        folderInput.readOnly = true;
        manualNote.hidden = true;
        resetReport();
        void checkFolder();
      } catch { /* 选择器不可用：保留手动输入这条路 */ }
    }

    async function checkFolder() {
      const path = folderInput.value.trim();
      if (!path) return;
      msg.textContent = '';
      msg.classList.remove('bad');
      try {
        const r = await ctx.invoke<FolderReport>('inspectFolder', [path]);
        candidateList.replaceChildren();
        renderReport(r);
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    async function findFolder() {
      msg.textContent = '';
      try {
        const hits = await ctx.invoke<string[]>('findFolders');
        candidateList.replaceChildren();
        candidateList.append(ui.h('div', null, hits.length ? t.setupCandidates(hits.length) : t.setupNoCandidates));
        for (const hit of hits) {
          candidateList.append(ui.button(hit, {
            size: 'sm',
            onClick: () => { folderInput.value = hit; void checkFolder(); },
          }));
        }
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    async function applyFolder() {
      if (!report?.runtime.usable) return;
      setupExpanded = false;
      await call('applyFolder', [report.root, { weights: pickedWeights ?? undefined, ref: pickedRef ?? undefined }]);
      void refresh();
    }

    // ---- gsv.cpp 加速（实验）：只有选中「本地 · gsv.cpp」时显示
    const gsvSec = ui.section(t.gsvTitle, t.gsvHint);
    const gsvLimits = ui.h('div', 'gsv-limits');
    gsvLimits.append(ui.h('div', 'gsv-detail gsv-warn', t.gsvLimitsTitle));
    const gsvLimitList = ui.h('ul');
    for (const text of [t.gsvLimitV5, t.gsvLimitNoTrain, t.gsvLimitQuality, t.gsvLimitVulkan, t.gsvLimitExperimental]) {
      gsvLimitList.append(ui.h('li', 'gsv-detail', text));
    }
    gsvLimits.append(gsvLimitList);

    const gsvDirBox = ui.h('div', 'gsv-cfg');
    const gsvDirInput = ui.input({ placeholder: t.gsvDirPh });
    const gsvInstallBtn = ui.button(t.gsvInstall, { variant: 'primary', size: 'sm', onClick: () => void call('gsvInstall') });
    const gsvReinstallBtn = ui.button(t.gsvReinstall, {
      size: 'sm',
      onClick: () => {
        void (async () => {
          if (!(await ui.confirm({ title: t.gsvReinstall, body: t.gsvReinstallConfirm }))) return;
          await call('gsvReinstall');
        })();
      },
    });
    const gsvCancelBtn = ui.button(t.cancel, { size: 'sm', onClick: () => void call('gsvCancelInstall') });
    const gsvDirActs = ui.actions();
    gsvDirActs.append(
      gsvInstallBtn,
      gsvReinstallBtn,
      gsvCancelBtn,
      ui.button(t.gsvChooseDir, { size: 'sm', onClick: () => void pickGsvDir() }),
      ui.button(t.gsvSave, { size: 'sm', onClick: () => void call('setGsvDir', [gsvDirInput.value]) }),
    );
    const gsvDirNote = ui.h('div', 'gsv-detail');
    const gsvJobNote = ui.h('div', 'gsv-detail');
    gsvJobNote.hidden = true;
    gsvDirBox.append(ui.h('div', 'gsv-detail', t.gsvDir), gsvDirInput, gsvDirActs, gsvDirNote, gsvJobNote);

    const gsvUrlBox = ui.h('div', 'gsv-cfg');
    const gsvUrlInput = ui.input({ placeholder: t.gsvUrlPh });
    const gsvUrlActs = ui.actions();
    gsvUrlActs.append(ui.button(t.gsvSave, { size: 'sm', onClick: () => void call('setGsvUrl', [gsvUrlInput.value]) }));
    gsvUrlBox.append(ui.h('div', 'gsv-detail', t.gsvUrl), gsvUrlInput, gsvUrlActs);

    const gsvRows = ui.h('div');
    const gsvStatsRow = row(t.statsLabel, gsvRows);
    const gsvDeviceRow = row(t.gsvDevice, gsvRows);
    const gsvDeviceSel = ui.select({ onChange: (v) => { if (v) void call('setGsvDevice', [v]); } });
    gsvDeviceRow.acts.append(gsvDeviceSel);
    const gsvServerRow = row(t.gsvService, gsvRows);
    const gsvStartBtn = ui.button(t.gsvStart, { size: 'sm', onClick: () => void call('start') });
    const gsvStopBtn = ui.button(t.gsvStop, { size: 'sm', onClick: () => void call('stop') });
    gsvServerRow.acts.append(gsvStartBtn, gsvStopBtn);

    const gsvTrainedNote = ui.h('div', 'gsv-detail gsv-warn', t.gsvTrainedIgnored);
    gsvTrainedNote.hidden = true;
    const gsvFoot = ui.actions();
    gsvFoot.append(ui.button(t.gsvBackToTorch, { size: 'sm', onClick: () => void call('setEngine', ['local', { localBackend: 'torch' }]) }));
    gsvSec.append(gsvLimits, gsvDirBox, gsvUrlBox, gsvRows, gsvTrainedNote, gsvFoot);
    gsvSec.hidden = true;

    async function pickGsvDir() {
      if (typeof ctx.pickPath !== 'function') return;
      try {
        const picked = await ctx.pickPath({ kind: 'directory', title: t.gsvChooseDir, currentPath: gsvDirInput.value.trim() || undefined });
        if (!picked) return;
        gsvDirInput.value = picked;
        await call('setGsvDir', [picked]);
      } catch { /* 选择器不可用：保留手动输入 */ }
    }

    // ---- SoftVoice（轻核语音，实验）：只有选中「本地 · SoftVoice」时显示
    const sfSec = ui.section(t.sfTitle, t.sfHint);
    const sfNote = ui.h('div', 'gsv-detail');
    const sfDirBox = ui.h('div', 'gsv-cfg');
    const sfDirInput = ui.input({ placeholder: t.sfRuntimeDirPh });
    const sfDirActs = ui.actions();
    const sfChooseDir = ui.button(t.sfChooseDir, { size: 'sm', onClick: () => void pickSfDir() });
    const sfCheckBtn = ui.button(t.sfCheck, { size: 'sm', onClick: () => void inspectSfDir() });
    const sfSaveBtn = ui.button(t.sfSave, { size: 'sm', onClick: () => void call('softvoiceSetDir', [sfDirInput.value]) });
    const sfInspectNote = ui.h('div', 'gsv-detail');
    sfDirActs.append(sfChooseDir, sfCheckBtn, sfSaveBtn);
    sfDirBox.append(ui.h('div', 'gsv-detail', t.sfRuntimeDir), sfDirInput, sfDirActs, sfInspectNote);

    const sfDownloadBox = ui.h('div', 'gsv-cfg');
    const sfInstallBtn = ui.button(t.sfDownload, { variant: 'primary', size: 'sm', onClick: () => void call('softvoiceInstall') });
    const sfInstallPortableBtn = ui.button(t.sfDownloadPortable, { size: 'sm', onClick: () => void call('softvoiceInstallPortable') });
    const sfReinstallBtn = ui.button(t.sfReinstall, {
      size: 'sm',
      onClick: () => {
        void (async () => {
          if (!(await ui.confirm({ title: t.sfReinstall, body: t.sfReinstallConfirm }))) return;
          await call('softvoiceReinstall');
        })();
      },
    });
    const sfCancelBtn = ui.button(t.sfCancelDownload, { size: 'sm', onClick: () => void call('softvoiceCancelInstall') });
    const sfDownloadActs = ui.actions();
    sfDownloadActs.append(sfInstallBtn, sfInstallPortableBtn, sfReinstallBtn, sfCancelBtn);
    const sfJobNote = ui.h('div', 'gsv-detail');
    sfJobNote.hidden = true;
    const sfDownloadNote = ui.h('div', 'gsv-detail', t.sfDownloadNote);
    sfDownloadBox.append(sfDownloadNote, sfDownloadActs, sfJobNote);

    const sfRows = ui.h('div');
    const sfDeviceRow = row(t.inferDevice, sfRows);
    const sfDeviceSel = ui.select({ onChange: (v) => { void call('softvoiceSetDevice', [v]); } });
    sfDeviceRow.acts.append(sfDeviceSel);
    const sfServiceRow = row(t.sfStatus, sfRows);
    const sfStartBtn = ui.button(t.sfStart, { size: 'sm', onClick: () => void call('softvoiceStart') });
    const sfStopBtn = ui.button(t.sfStop, { size: 'sm', onClick: () => void call('softvoiceStop') });
    const sfRestartBtn = ui.button(t.sfRestart, { size: 'sm', onClick: () => void call('softvoiceRestart') });
    sfServiceRow.acts.append(sfStartBtn, sfStopBtn, sfRestartBtn);
    const sfEngineInfo = ui.h('div', 'gsv-detail');
    sfEngineInfo.hidden = true;
    const sfSwitchNote = ui.h('div', 'gsv-detail');
    sfSwitchNote.hidden = true;

    const sfVoiceNote = ui.h('div', 'gsv-detail');
    const sfCredit = ui.h('div', 'gsv-detail');
    const sfCreditLink = document.createElement('a');
    sfCreditLink.href = 'https://github.com/Kpect10086/softvoice-stream';
    sfCreditLink.target = '_blank';
    sfCreditLink.rel = 'noreferrer noopener';
    sfCreditLink.textContent = 'https://github.com/Kpect10086/softvoice-stream';
    sfCredit.append(document.createTextNode(t.sfCreditPrefix), sfCreditLink);

    sfSec.append(sfNote, sfDirBox, sfDownloadBox, sfRows, sfEngineInfo, sfSwitchNote, sfVoiceNote, sfCredit);
    sfSec.hidden = true;

    async function pickSfDir(): Promise<void> {
      if (typeof ctx.pickPath !== 'function') return;
      try {
        const picked = await ctx.pickPath({ kind: 'directory', title: t.sfChooseDir, currentPath: sfDirInput.value.trim() || undefined });
        if (!picked) return;
        sfDirInput.value = picked;
        await call('softvoiceSetDir', [picked]);
      } catch { /* 选择器不可用：保留手动输入 */ }
    }

    async function inspectSfDir(): Promise<void> {
      try {
        const report = await ctx.invoke<PanelState['softvoice']['runtime']>('softvoiceInspect', [sfDirInput.value.trim()]);
        if (!report) { sfInspectNote.textContent = t.sfRuntimeMissing; return; }
        sfInspectNote.textContent = report.ok
          ? (report.speechOnly ? t.sfRuntimePortable(report.root) : t.sfRuntimeReady(report.root))
          : report.problem ?? t.sfRuntimeSlim('');
        sfInspectNote.classList.toggle('gsv-bad', !report.ok);
      } catch (err) {
        sfInspectNote.textContent = errText(err);
        sfInspectNote.classList.add('gsv-bad');
      }
    }

    // 全局路径提示：放在引擎选择上方，覆盖所有本地引擎/托管目录。
    const pathWarn = makePathWarnBanner(ui);
    // 诊断包：跨引擎通用，云端/本地都能看到。
    const diagSec = ui.section(t.diagTitle, t.diagHint);
    const diagActs = ui.actions();
    const diagBtn = ui.button(t.diagExport, { size: 'sm', onClick: () => void exportDiag() });
    const diagNote = ui.h('span', 'gsv-detail');
    diagActs.append(diagBtn);
    diagSec.append(diagActs, diagNote);
    async function exportDiag(): Promise<void> {
      diagBtn.disabled = true;
      diagNote.textContent = t.diagExporting;
      try {
        const res = await ctx.invoke<{ path: string; bytes: number }>('diagExport');
        diagNote.textContent = t.diagSaved(res.path, res.bytes);
      } catch (err) {
        diagNote.textContent = errText(err);
      } finally {
        diagBtn.disabled = false;
      }
    }

    // 未选引擎时整组本地设置隐藏；msg 留在外面，引擎相关的报错仍能看到。
    const localBox = ui.h('div');
    localBox.append(setup, status, models);
    ctx.root.append(pathWarn, engineSec, diagSec, gsvSec, sfSec, localBox, test, restartBar, msg);

    const setPill = (el: HTMLElement, label: string, tone: 'on' | 'off' | 'warn' | 'bad') => {
      el.textContent = label;
      el.dataset.tone = tone;
    };

    /** 状态卡里的实测行：样本够了显示 RTF 与首包，不够显示收集进度。 */
    const renderStats = (el: ReturnType<typeof row>, st: PanelState['stats']) => {
      if (st.rtf !== null && st.firstMs !== null) {
        setPill(el.pill, t.statsRtf(st.rtf), 'on');
        el.detail.textContent = t.statsDetail(st.firstMs, st.samples);
      } else {
        setPill(el.pill, '', 'off');
        el.detail.textContent = t.statsCollecting(st.samples, st.needed);
      }
    };

    function renderSf(s: PanelState): void {
      const sf = s.softvoice;
      if (document.activeElement !== sfDirInput && sfDirInput.value !== sf.configuredDir) sfDirInput.value = sf.configuredDir;
      const mac = s.platform === 'darwin';
      sfNote.textContent = !sf.platformSupported
        ? t.sfPlatformUnsupported
        : mac ? (sf.downloadPublished ? t.sfMacHint : t.sfMacUnpublished) : '';
      sfNote.classList.toggle('gsv-bad', !sf.platformSupported);
      sfDownloadBox.hidden = mac && !sf.downloadPublished;
      sfDownloadNote.textContent = mac ? t.sfMacDownloadNote : t.sfDownloadNote;
      const report = sf.runtime;
      if (!sf.dir) sfInspectNote.textContent = t.sfRuntimeMissing;
      else if (!report) sfInspectNote.textContent = t.sfRuntimeMissing;
      else if (report.ok && report.speechOnly) sfInspectNote.textContent = t.sfRuntimePortable(report.root);
      else if (report.ok) sfInspectNote.textContent = t.sfRuntimeReady(report.root);
      else if (report.speechOnly) sfInspectNote.textContent = report.problem ?? t.sfRuntimeSlim('');
      else sfInspectNote.textContent = report.problem ?? '';
      sfInspectNote.classList.toggle('gsv-bad', !!report && !report.ok);

      const job = sf.job;
      const portable = sf.portable;
      const fullWorking = job.phase === 'working';
      const portableWorking = portable.job.phase === 'working';
      const working = fullWorking || portableWorking;
      const activeJob = fullWorking ? job : portableWorking ? portable.job : null;
      const installed = !!sf.fullRuntime?.ok;
      const managedReady = installed;
      const portableInstalled = !!portable.runtime?.ok;
      sfInstallBtn.hidden = working || installed || managedReady;
      sfInstallPortableBtn.hidden = working || portableInstalled || mac;
      sfReinstallBtn.hidden = working || !!sf.configuredDir || (!installed && !managedReady);
      sfCancelBtn.hidden = !working;
      if (activeJob) {
        sfJobNote.hidden = false;
        sfJobNote.classList.remove('gsv-bad');
        const totalBytes = activeJob.total || activeJob.bytes;
        sfJobNote.textContent = `${t.sfInstalling} ${sizeText(activeJob.done)} / ${sizeText(totalBytes)}${activeJob.detail ? ` · ${activeJob.detail}` : ''}`;
      } else if ((job.phase === 'error' && !installed) || (portable.job.phase === 'error' && !portableInstalled)) {
        sfJobNote.hidden = false;
        sfJobNote.classList.add('gsv-bad');
        const err = job.phase === 'error' && !installed ? job.detail : portable.job.detail;
        sfJobNote.textContent = t.sfDownloadFailed(err ?? '');
      } else {
        sfJobNote.hidden = true;
        sfJobNote.classList.remove('gsv-bad');
      }

      const sv = sf.server;
      if (sf.switching) setPill(sfServiceRow.pill, t.sfSwitching, 'warn');
      else if (sv.phase === 'ready' && sv.warmed) setPill(sfServiceRow.pill, t.sfPhaseReady, 'on');
      else if (sv.phase === 'starting' || sv.warming) setPill(sfServiceRow.pill, sv.warming ? t.warming : t.starting, 'warn');
      else if (sv.phase === 'error') setPill(sfServiceRow.pill, t.error, 'bad');
      else setPill(sfServiceRow.pill, t.sfPhaseStopped, 'off');
      sfServiceRow.detail.textContent = sf.switching
        ? (sf.pendingVoiceKey ? `${t.sfSwitching} (${sf.pendingVoiceKey})` : t.sfSwitching)
        : sv.phase === 'ready' && sv.startMs ? `${t.sfPhaseReady} · ${t.startMs(Math.round(sv.startMs / 1000))}` : sv.detail ?? '';
      const sfKey = `${sf.deviceSelected}|${sf.devices.map((d) => `${d.index}:${d.name}:${d.kind ?? ''}`).join('|')}`;
      if (sfKey !== sfDeviceKey) {
        sfDeviceKey = sfKey;
        sfDeviceSel.replaceChildren();
        const add = (value: string, label: string) => {
          const option = ui.h('option', null, label);
          option.value = value;
          sfDeviceSel.append(option);
        };
        add('', t.inferDeviceAuto);
        for (const d of sf.devices) {
          const suffix = d.kind === 'integrated' ? (zh ? '（核显）' : ' (iGPU)') : d.kind === 'discrete' ? (zh ? '（独显）' : ' (dGPU)') : '';
          add(d.name, `${d.name}${suffix}`);
        }
        if (sf.deviceSelected && !sf.devices.some((d) => d.name === sf.deviceSelected)) add(sf.deviceSelected, sf.deviceSelected);
      }
      sfDeviceSel.value = sf.deviceSelected;
      setPill(sfDeviceRow.pill, sf.deviceActual ?? (sf.deviceSelected || t.inferDeviceAuto), sf.deviceActual ? 'on' : 'off');
      const health = sv.health;
      sfEngineInfo.hidden = !health;
      if (health) {
        const frames = sv.frames ?? health.voice?.frames;
        const pad = health.fast?.refPadFrames ?? 0;
        const fa = health.fast?.flashAttention === true;
        const cache = health.cache?.enabled === true ? sizeText(health.cache.maxBytes ?? 8 * 1024 * 1024) : t.sfOff;
        sfEngineInfo.textContent = t.sfEngineInfo(frames == null ? '—' : String(frames), pad, fa, cache, health.gate ?? '—');
      }
      const busy = sf.switching || working;
      sfStartBtn.hidden = sv.phase === 'ready' || sv.phase === 'starting';
      sfStopBtn.hidden = sv.phase === 'stopped';
      sfRestartBtn.hidden = sv.phase === 'stopped' && !installed && !portableInstalled;
      sfStartBtn.disabled = busy || !sf.platformSupported;
      sfStopBtn.disabled = sf.switching;
      sfRestartBtn.disabled = busy || !sf.platformSupported;
      sfInstallBtn.disabled = busy || !sf.platformSupported;
      sfReinstallBtn.disabled = busy || !sf.platformSupported;
      sfInstallPortableBtn.disabled = busy || !sf.platformSupported || mac;
      sfSwitchNote.hidden = !sf.lastSwitchError;
      if (sf.lastSwitchError) {
        sfSwitchNote.textContent = sf.lastSwitchError;
        sfSwitchNote.classList.add('gsv-bad');
      }

      const currentKey = sf.voiceKey || 'builtin';
      const currentName = currentKey === 'builtin' ? t.sfBuiltin
        : ((sf.voices.find((v) => v.key === currentKey) ?? sf.presets.find((v) => v.key === currentKey))?.name || currentKey);
      sfVoiceNote.textContent = `${t.sfCurrentVoice(currentName)} · ${t.sfVoicesInVoicePanel}`;
    }

    function render(s: PanelState) {
      state = s;
      pathWarn.hidden = !s.pathWarnings.length;
      pathWarn.textContent = s.pathWarnings.length ? pathWarningsText(s, t) : '';
      // 引擎：未选择时只留顶部提示；选好后只显示所选引擎的设置。
      const gsv = s.engine === 'local' && s.localBackend === 'gsv-cpp';
      const softvoice = s.engine === 'local' && s.localBackend === 'softvoice';
      engineSel.value = softvoice ? 'local:softvoice' : gsv ? 'local:gsv' : (s.engine ?? '');
      for (const option of Array.from(engineSel.options)) {
        if (option.value === 'local:softvoice') option.hidden = !s.softvoice.platformSupported;
      }
      // 关闭后整行（含「不再提醒」入口）一起隐藏；恢复走配置页的「显示引擎推荐」。不启用时没有可推荐的引擎。
      engineRecommend.hidden = !s.recommendHints || s.engine === 'none';
      engineRecommendText.textContent = recommendText(s.recommend);
      engineUnset.hidden = s.engine !== null;
      engineDisabled.hidden = s.engine !== 'none';
      localBox.hidden = s.engine !== 'local' || gsv || softvoice;
      gsvSec.hidden = !gsv;
      sfSec.hidden = !softvoice;
      // 试听对三个本地后端都可用；云端与未选择时不显示。
      test.hidden = s.engine !== 'local';
      renderStats(statsRow, s.stats);
      if (softvoice) statsRow.detail.textContent = `${statsRow.detail.textContent}${t.statsSoftvoiceNote}`;
      streamCheck.setChecked(s.streamingOff);
      if (softvoice) renderSf(s);
      if (gsv) {
        renderStats(gsvStatsRow, s.stats);
        const g = s.gsv;
        if (document.activeElement !== gsvDirInput) gsvDirInput.value = g.dir;
        if (document.activeElement !== gsvUrlInput) gsvUrlInput.value = g.url;
        const report = g.report;
        gsvDirNote.textContent = report
          ? (report.ok ? t.gsvReportReady(report.root) : report.problem ?? '')
          : (g.dir.trim() ? '' : t.gsvDirMissing);
        gsvDirNote.classList.toggle('gsv-bad', !!report && !report.ok);
        // 一键包安装：托管目录和当前可用目录都没有才显示「安装」；
        // 已有可用目录（不管是托管装的还是手动选的）只留「重新下载并替换」。
        const job = g.job;
        const installed = !!report?.ok;
        const managedReady = job.phase === 'ready';
        gsvInstallBtn.hidden = installed || managedReady || job.phase === 'working';
        gsvReinstallBtn.hidden = !installed || job.phase === 'working';
        gsvCancelBtn.hidden = job.phase !== 'working';
        if (job.phase === 'working') {
          gsvJobNote.hidden = false;
          gsvJobNote.classList.remove('gsv-bad');
          gsvJobNote.textContent = `${t.gsvInstalling} ${sizeText(job.done)} / ${sizeText(job.total)}${job.detail ? ` · ${job.detail}` : ''}`;
        } else if (job.phase === 'error' && !installed) {
          gsvJobNote.hidden = false;
          gsvJobNote.classList.add('gsv-bad');
          gsvJobNote.textContent = `${t.error}: ${job.detail ?? ''}`;
        } else {
          gsvJobNote.hidden = true;
          gsvJobNote.classList.remove('gsv-bad');
        }
        const gsvOptionKey = `${g.device}|${g.devices.map((d) => `${d.index}:${d.name}`).join('|')}`;
        if (gsvOptionKey !== gsvDeviceKey) {
          gsvDeviceKey = gsvOptionKey;
          gsvDeviceSel.replaceChildren();
          const add = (value: string, label: string) => {
            const option = ui.h('option', null, label);
            option.value = value;
            gsvDeviceSel.append(option);
          };
          add('vulkan', t.gsvDeviceVulkan);
          for (const d of g.devices) add(`vulkan:${d.index}`, `GPU ${d.index} · ${d.name}`);
          add('cpu', t.gsvDeviceCpu);
          if (![...gsvDeviceSel.options].some((o) => o.value === g.device)) add(g.device, g.device);
        }
        gsvDeviceSel.value = g.device;
        const gs = g.server;
        const gsvDeviceLabel = (value: string): string => {
          if (value === 'vulkan') return t.gsvDeviceVulkan;
          if (value === 'cpu') return t.gsvDeviceCpu;
          const m = /^vulkan:(\d+)$/.exec(value);
          if (m) {
            const dev = g.devices.find((d) => String(d.index) === m[1]);
            return `GPU ${m[1]}${dev ? ` · ${dev.name}` : ''}`;
          }
          return value;
        };
        const gsvActual = g.deviceActual ?? (gs.external ? t.gsvExternal : null);
        const gsvActualLabel = gsvActual ? gsvDeviceLabel(gsvActual) : '';
        const gsvPill = gsvActual && gsvActualLabel && gsvActual.startsWith('vulkan:') && g.device === 'vulkan'
          ? `${t.inferDeviceAuto} · ${gsvActualLabel}`
          : gsvActualLabel;
        setPill(gsvDeviceRow.pill, gsvPill, gsvActual ? 'on' : 'off');
        if (gs.phase === 'ready' && gs.warmed) setPill(gsvServerRow.pill, gs.external ? t.gsvExternal : t.gsvRunning, 'on');
        else if (gs.phase === 'starting' || gs.warming) setPill(gsvServerRow.pill, gs.warming ? t.warming : t.starting, 'warn');
        else if (gs.phase === 'error') setPill(gsvServerRow.pill, t.error, 'bad');
        else setPill(gsvServerRow.pill, t.stopped, 'off');
        gsvServerRow.detail.textContent = gs.phase === 'ready' && gs.startMs ? t.startMs(Math.round(gs.startMs / 1000)) : gs.detail ?? '';
        gsvStartBtn.hidden = gs.phase !== 'stopped' && gs.phase !== 'error';
        gsvStopBtn.hidden = gs.phase === 'stopped';
        gsvTrainedNote.hidden = !g.trainedIgnored;
      }
      engineCloudNote.hidden = s.engine !== 'cloud';
      if (s.engine === 'cloud') engineCloudNote.textContent = `${cloudSummary(s, t)} · ${t.engineCloudWhere}`;
      // 已有 GPT-SoVITS：先用配置回填一次输入框，之后交给用户自己改。
      if (!setupPrimed) {
        setupPrimed = true;
        if (s.setup.runtimeDir) folderInput.value = s.setup.runtimeDir;
        if (s.setup.serverUrl) serviceInput.value = s.setup.serverUrl;
        serviceRemoteNote.hidden = isLoopback(serviceInput.value) || !serviceInput.value.trim();
        showSetup(s.setup.mode === 'remote' ? 'remote' : 'own');
      }
      const setupLabel = s.setup.mode === 'remote' ? t.setupModeRemote
        : s.setup.mode === 'own' ? t.setupModeOwn : t.setupModeManaged;
      const setupPath = s.setup.mode === 'remote' ? s.setup.serverUrl.trim() : s.setup.mode === 'own' ? s.setup.runtimeDir.trim() : '';
      setupReady = s.setup.ready;
      if (!setupReady) setupExpanded = false;
      setupNow.textContent = t.setupCurrent(setupPath ? `${setupLabel} · ${setupPath}` : setupLabel);
      syncSetup();
      const bad = s.engine === 'cloud' || s.engine === 'none' || gsv || softvoice ? null : s.mismatch;
      engineMismatch.hidden = !bad;
      if (bad) engineMismatch.textContent = t.modelMismatch(modelLabel(bad.want), modelLabel(bad.current));
      const unsupportedLang = softvoice ? s.softvoice.languageUnsupported : s.languageUnsupported;
      engineLangWarn.hidden = !unsupportedLang;
      engineLangWarn.classList.toggle('gsv-bad', !!unsupportedLang);
      if (unsupportedLang) {
        const labels: Record<string, string> = {
          yue: '粤语 / yue', ko: '韩语 / ko', de: '德语 / de', fr: '法语 / fr',
          es: '西班牙语 / es', it: '意大利语 / it', ru: '俄语 / ru', pt: '葡萄牙语 / pt',
        };
        const label = labels[unsupportedLang] ?? unsupportedLang;
        engineLangWarn.textContent = softvoice ? t.sfLangUnsupported(label) : t.langSoftvoiceOnly(label);
      }
      // 推理档
      setPill(tierRow.pill, s.tier === 'cuda' ? t.tierCuda : s.tier === 'rocm' ? t.tierRocm : t.tierCpu, 'on');
      // 自动档说明实际选了哪一档；显式选了显卡档但机器不支持时提前警告，别等下了几个 GB 运行时才失败。
      // macOS 没有可下载的运行时包：直接说明要走自备运行时，别落到「没有检测到独立显卡」那种说法上。
      const explain = s.platform !== 'win32'
        ? (s.tier === 'cuda' ? t.tierCudaMissing(s.gpu)
          : s.tier === 'rocm' ? t.tierRocmMissing(null)
            : t.tierMac)
        : s.tierSetting === 'auto'
          ? (s.gpuProbe.status === 'failed' ? t.tierProbeFailed(s.gpuProbe.error)
            : s.cudaFound ? t.tierAuto(true)
              : s.amd.kind === 'supported'
                ? (s.tier === 'rocm' ? t.tierAutoRocm(s.amd.gpu.gfx) : t.tierRocmUnpublished(s.amd.gpu.gfx))
                : s.gpu === 'amd'
                  ? (s.amd.kind === 'unsupported' && s.amd.integrated ? t.tierNoDiscrete : t.tierAmdUnsupported(s.amd.kind === 'unsupported' ? s.amd.name : ''))
                  : t.tierAuto(false))
          : s.tier === 'cuda' && !s.cudaFound
            ? (s.gpuProbe.status === 'failed' ? t.tierCudaProbeFailed(s.gpuProbe.error) : t.tierCudaMissing(s.gpu))
            : s.tier === 'rocm' && s.amd.kind !== 'supported' ? t.tierRocmMissing(s.amd.kind === 'unsupported' ? s.amd.name : null)
              : '';
      tierRow.detail.textContent = [explain, t.modelLine(s.version === 'v5turbo' ? 'V5 turbo' : 'V2 Pro Plus')].filter(Boolean).join(' · ');
      const tdKey = `${s.torchDevice.selected}|${s.torchDevice.devices.map((d) => `${d.index}:${d.name}:${d.arch ?? ''}`).join('|')}`;
      if (tdKey !== torchDeviceKey) {
        torchDeviceKey = tdKey;
        torchDeviceSel.replaceChildren();
        const add = (value: string, label: string) => {
          const option = ui.h('option', null, label);
          option.value = value;
          torchDeviceSel.append(option);
        };
        add('', t.inferDeviceAuto);
        for (const d of s.torchDevice.devices) {
          add(String(d.index), `GPU ${d.index} · ${d.name || d.arch || ''}${d.name && d.arch ? ` (${d.arch})` : ''}`);
        }
        if (s.torchDevice.selected && !s.torchDevice.devices.some((d) => String(d.index) === s.torchDevice.selected)) {
          add(s.torchDevice.selected, `GPU ${s.torchDevice.selected}`);
        }
      }
      torchDeviceSel.value = s.torchDevice.selected;
      if (s.tier === 'cpu') {
        torchDeviceSel.hidden = true;
        setPill(torchDeviceRow.pill, 'CPU', 'on');
      } else {
        torchDeviceSel.hidden = !s.torchDevice.devices.length;
        const picked = s.torchDevice.devices.find((d) => String(d.index) === s.torchDevice.selected);
        const autoDev = s.torchDevice.devices[0];
        const shown = s.torchDevice.selected
          ? `GPU ${s.torchDevice.selected}${picked ? ` · ${picked.name || picked.arch || ''}` : ''}`
          : `${t.inferDeviceAuto}${autoDev ? ` · GPU ${autoDev.index}${autoDev.name || autoDev.arch ? ` · ${autoDev.name || autoDev.arch}` : ''}` : ''}`;
        setPill(torchDeviceRow.pill, shown, 'on');
      }
      // 运行时与权重
      const managed = s.backend === 'managed';
      runtimeRow.acts.hidden = !managed;
      if (s.backend === 'remote') { setPill(runtimeRow.pill, t.remote, 'on'); runtimeRow.detail.textContent = s.runtime.dir; }
      else if (s.backend === 'own') { setPill(runtimeRow.pill, s.runtime.own ? t.ownRuntime : t.error, s.runtime.own ? 'on' : 'bad'); runtimeRow.detail.textContent = s.runtime.dir; }
      else jobRow(runtimeRow, s.runtime, s.runtime.published ? null : t.unpublished);
      weightsRow.pill.parentElement!.hidden = !managed;
      if (managed) jobRow(weightsRow, s.weights, null);
      // 权重来源：自备 / 内置，填错了在这里能直接看到原因
      if (s.trained.problem) {
        setPill(trainedRow.pill, t.error, 'bad');
        trainedRow.detail.textContent = s.trained.problem;
      } else if (s.trained.weights) {
        setPill(trainedRow.pill, s.trained.official ? t.trainedOfficial : t.trainedOwn, 'on');
        trainedRow.detail.textContent = `${baseName(s.trained.weights.gpt)} + ${baseName(s.trained.weights.sovits)}`;
      } else {
        setPill(trainedRow.pill, t.trainedBuiltin, 'on');
        trainedRow.detail.textContent = t.trainedHint;
      }
      const toDownload = (s.runtime.phase === 'ready' ? 0 : s.runtime.bytes) + (s.weights.phase === 'ready' ? 0 : s.weights.bytes);
      installBtn.textContent = toDownload ? t.installSize(MB(toDownload)) : t.install;
      // 运行时与权重都齐了就没有可下载的东西：别再摆一个「安装并启动」，
      // 否则用户以为还要下载，点下去会走到安装流程。启动用下面「推理服务」那一行的按钮。
      installBtn.hidden = toDownload === 0;
      const busy = s.runtime.phase === 'working' || s.weights.phase === 'working';
      installBtn.disabled = busy || !s.runtime.published || (s.runtime.phase === 'ready' && s.weights.phase === 'ready' && s.server.phase !== 'stopped' && s.server.phase !== 'error');
      cancelBtn.hidden = !busy;
      // 推理服务
      serverRow.pill.parentElement!.hidden = s.backend === 'remote';
      const sv = s.server;
      if (sv.phase === 'ready' && sv.warmed) setPill(serverRow.pill, t.running, 'on');
      else if (sv.phase === 'starting' || sv.warming) setPill(serverRow.pill, sv.warming ? t.warming : t.starting, 'warn');
      else if (sv.phase === 'error') setPill(serverRow.pill, t.error, 'bad');
      else setPill(serverRow.pill, t.stopped, 'off');
      serverRow.detail.textContent = sv.phase === 'ready' && sv.startMs ? t.startMs(Math.round(sv.startMs / 1000)) : sv.detail ?? '';
      startBtn.hidden = sv.phase !== 'stopped' && sv.phase !== 'error';
      stopBtn.hidden = sv.phase === 'stopped';
      // 页脚条：只在本地引擎运行/异常时出现；启动中/预热中保持禁用并给出文案。
      const starting = sv.phase === 'starting' || sv.warming;
      if (restartLock && Date.now() - restartLock > 1500 && !starting) restartLock = 0;
      restartBar.hidden = gsv || softvoice || s.engine !== 'local' || s.backend === 'remote' || sv.phase === 'stopped';
      restartBtn.disabled = !!restartLock || starting;
      restartNote.hidden = !starting && sv.phase !== 'error';
      restartNote.textContent = starting
        ? (sv.warming ? t.warming : t.starting)
        : sv.phase === 'error' ? `${t.error}: ${sv.detail ?? ''}` : '';
      restartNote.classList.toggle('is-bad', !starting && sv.phase === 'error');
      output.textContent = sv.phase === 'error' || sv.phase === 'starting' ? s.output.join('\n') : '';
      output.hidden = !output.textContent;
      // 队列与上次错误（音色在配置页管理，这里只显示状态）
      const clip = (text: string): string => (text.length > 120 ? `${text.slice(0, 120)}…` : text);
      said.textContent = s.lastSpoken ? t.lastSpoken(s.lastSpoken.translated, clip(s.lastSpoken.text)) : '';
      queue.textContent = [s.queue ? t.queue(s.queue) : '', s.lastError ? `${t.lastError}:${s.lastError}` : ''].filter(Boolean).join(' · ');
    }

    function jobRow(r: ReturnType<typeof row>, job: PanelState['runtime'] | PanelState['weights'], note: string | null) {
      if (job.phase === 'ready') setPill(r.pill, t.ready, 'on');
      else if (job.phase === 'working') setPill(r.pill, `${t.working} ${pct(job.done, job.total)}`, 'warn');
      else if (job.phase === 'error') setPill(r.pill, t.error, 'bad');
      else setPill(r.pill, t.absent, 'off');
      r.detail.textContent = job.phase === 'error' ? job.detail ?? '' : job.phase === 'working' ? job.detail ?? '' : note ?? job.dir;
    }

    const refresh = async () => {
      try { render(await ctx.invoke<PanelState>('state')); } catch (err) { if (!state) msg.textContent = errText(err); }
    };
    void refresh();
    void loadUsage();
    ctx.interval(() => void refresh(), 1000);
  },
};

/**
 * 「音色」面板：L0 引擎（本地 / 云端）；L1 按引擎显示一组音色——
 * 本地是预设 + 自定义音色，云端是云端音色清单与连接参数（含密钥输入框）。
 * 保存/删除立即生效并刷新；密钥只回显掩码，留空或提交掩码都表示不修改。
 */
const voicesPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    const { ui } = ctx;
    const t = panelText(ctx.language);
    const msg = ui.msgline();
    let state: PanelState | null = null;
    let editingId: string | null = null;
    let primed = false;
    let primedProvider = '';
    let voiceSig = '';
    // 云端清单分页：只改本地页码，翻页不发请求、也不动已选中的音色。
    let cloudPage = 1;
    let cloudSelectedPage = 0;
    // 清单是否收起：面板本地状态，不写配置；重开面板默认展开。
    let cloudCollapsed = false;

    // 返回是否成功：失败时保留表单与错误提示，别让用户以为「点了没反应」。
    const call = async (
      method: string,
      args: unknown[] = [],
      onError?: (text: string) => void,
    ): Promise<boolean> => {
      msg.textContent = '';
      msg.classList.remove('bad');
      try {
        const next = await ctx.invoke<PanelState | { text: string; failed?: true }>(method, args);
        if (!next) return false;
        // 失败/提示类回执（拉清单没密钥、404、超时…）也要显示出来，不能悄悄丢掉。
        if (!('backend' in next)) {
          if ('text' in next) {
            if (onError) onError(next.text);
            else {
              msg.textContent = next.text;
              msg.classList.toggle('bad', !!next.failed);
            }
            ui.toast(next.text);
          }
          return false;
        }
        render(next);
        if (next.notice) {
          const { text, bad } = noticeText(next.notice, t);
          msg.textContent = text;
          msg.classList.toggle('bad', bad);
          ui.toast(text);
        }
        return true;
      } catch (err) {
        const text = errText(err);
        if (onError) onError(text);
        else {
          msg.textContent = text;
          msg.classList.add('bad');
        }
        return false;
      }
    };

    // ---- 引擎选择已移到「语音」页顶部；这里只在没选引擎 / 不启用时给一条提示
    const unsetNote = ui.h('div', 'gsv-detail', t.engineUnsetVoices);
    const disabledNote = ui.h('div', 'gsv-detail', t.engineDisabledVoices);
    // 推理模型与当前音色权重的版本冲突：保存不再拦，但这里要看得见。
    const mismatchNote = ui.h('div', 'gsv-detail');
    const pathWarn = makePathWarnBanner(ui);

    // 旧宿主没有 foldSheet 时退回普通卡，不白屏。
    const foldSheet = (ui as unknown as {
      foldSheet?: (id: string, opts: { title: string; desc?: string; defaultOpen?: boolean }) => WebUiSheet;
    }).foldSheet;
    const card = (id: string, title: string, desc: string): WebUiSheet => {
      if (typeof foldSheet === 'function') return foldSheet.call(ui, id, { title, desc, defaultOpen: true });
      return ui.sheet({ title, desc });
    };

    // ---- 台词与翻译：原「音色与台词」页搬过来的字段，选项与写盘行为保持一致
    const speechCard = card('voices-speech', t.speechTitle, t.speechHint);
    void (async () => {
      try {
        const resp = await ctx.invoke<ConfigResp>('config', ['world:gpt-sovits', '', false]);
        const moved = ['textLang', 'translateEndpoint', 'translateApiKeySecret', 'translateModel', 'speed', 'seed', 'promptLanguage'];
        speechCard.body.replaceChildren();
        for (const f of resp.properties.filter((item) => moved.some((name) => item.key.endsWith(`.${name}`)))) {
          mountConfigField(ctx, speechCard.body, f, resp.values[f.key]);
        }
      } catch (err) {
        speechCard.body.replaceChildren(ui.h('div', 'gsv-detail', errText(err)));
      }
    })();

    // ---- L1 本地：预设音色 + 自定义音色
    const localCard = card('voices-local', t.localGroup, t.localGroupDesc);
    localCard.body.append(ui.h('div', 'gsv-detail', t.preset));
    const presetList = ui.h('div');
    const presetPills = new Map<string, HTMLElement>();
    for (const id of VOICE_PRESETS) {
      const line = ui.h('div', 'gsv-row');
      const pill = ui.h('span', 'gsv-pill');
      const acts = ui.h('span', 'gsv-acts');
      acts.append(ui.button(t.use, { size: 'sm', onClick: () => void call('use', [id]) }));
      line.append(ui.h('span', 'gsv-name', presetLabel(id, ctx.language)), pill, ui.h('span', 'gsv-detail', presetFileLabel(id)), acts);
      presetList.append(line);
      presetPills.set(id, pill);
    }
    localCard.body.append(presetList);

    const sec = ui.h('div');
    const list = ui.h('div');
    const addBtn = ui.button(t.addVoice, { variant: 'primary', size: 'sm', onClick: () => openForm(null) });
    const form = ui.h('div');
    form.hidden = true;
    const fName = ui.input({ placeholder: t.voiceNamePh });
    const fAudio = ui.input({});
    fAudio.type = 'file';
    fAudio.accept = '.wav,audio/wav';
    const fText = ui.textarea({});
    fText.rows = 2;
    // 自备权重：路径框 + 原生「选择文件」；拖文件进来时按分片上传（浏览器拿不到本地路径）。
    const weightPicker = (placeholder: string, extension: string) => {
      const input = ui.input({ placeholder });
      input.title = t.weightDragHint;
      const status = ui.h('div', 'gsv-detail');
      let busy = false;
      const pick = ui.button(t.chooseFile, {
        size: 'sm',
        onClick: () => {
          void ctx.pickPath({ kind: 'file', extensions: [extension], currentPath: input.value }).then((p) => {
            if (p) input.value = p;
          });
        },
      });
      const row = ui.h('div', 'gsv-acts');
      input.style.flex = '1';
      row.append(input, pick);
      const wrap = ui.h('div');
      wrap.append(row, status);
      const upload = async (file: File): Promise<void> => {
        if (busy) return;
        if (!file.name.toLowerCase().endsWith(extension)) {
          status.textContent = t.weightWrongType(extension);
          status.classList.add('gsv-bad');
          return;
        }
        busy = true;
        input.disabled = true;
        status.classList.remove('gsv-bad');
        let id = '';
        try {
          const begun = await ctx.invoke<{ id: string }>('weightUploadBegin', [file.name]);
          id = begun.id;
          const chunk = 8 * 1024 * 1024;
          for (let offset = 0; offset < file.size; offset += chunk) {
            const bytes = new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer());
            let bin = '';
            for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
            await ctx.invoke('weightUploadChunk', [id, btoa(bin)]);
            status.textContent = t.weightUploading(Math.min(99, Math.round(((offset + bytes.length) / Math.max(1, file.size)) * 100)));
          }
          const done = await ctx.invoke<{ path: string }>('weightUploadEnd', [id]);
          input.value = done.path;
          status.textContent = t.weightUploaded(baseName(done.path));
        } catch (err) {
          if (id) void ctx.invoke('weightUploadAbort', [id]).catch(() => {});
          status.textContent = t.weightUploadFailed(errText(err));
          status.classList.add('gsv-bad');
        } finally {
          busy = false;
          input.disabled = false;
        }
      };
      row.addEventListener('dragover', (event) => { event.preventDefault(); });
      row.addEventListener('drop', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const file = event.dataTransfer?.files?.[0];
        if (file) void upload(file);
      });
      return {
        el: wrap,
        get: () => input.value,
        set: (path: string) => { input.value = path; status.textContent = ''; status.classList.remove('gsv-bad'); },
      };
    };
    const gptField = weightPicker(`${t.chooseFile} · .ckpt`, '.ckpt');
    const sovitsField = weightPicker(`${t.chooseFile} · .pth`, '.pth');
    // 报错贴着对应输入框：参考音频时长错误不要跑到页面最下面。
    const audioError = ui.h('div', 'gsv-detail gsv-bad');
    /** 编辑时文件框是空的（浏览器不允许给 file input 赋值），这里显示正在用的文件名。 */
    const audioCurrent = ui.h('div', 'gsv-detail');
    audioCurrent.hidden = true;
    const textError = ui.h('div', 'gsv-detail gsv-bad');
    const weightsError = ui.h('div', 'gsv-detail gsv-bad');
    const formError = ui.h('div', 'gsv-detail gsv-bad');
    for (const box of [audioError, textError, weightsError, formError]) box.hidden = true;
    const setFieldError = (box: HTMLElement, text: string): void => {
      box.textContent = text;
      box.hidden = !text;
    };
    const clearFormErrors = (): void => {
      for (const box of [audioError, textError, weightsError, formError]) setFieldError(box, '');
    };
    const showFormError = (text: string): void => {
      const audio = /参考音频|3[–-]10|WAV|音频/.test(text);
      const script = !audio && /台本/.test(text);
      const weights = !audio && !script && /权重/.test(text);
      setFieldError(audioError, audio ? text : '');
      setFieldError(textError, script ? text : '');
      setFieldError(weightsError, weights ? text : '');
      setFieldError(formError, audio || script || weights ? '' : text);
    };
    const saveBtn = ui.button(t.saveVoice, { variant: 'primary', size: 'sm', onClick: () => void save() });
    const cancelBtn = ui.button(t.cancelAdd, { size: 'sm', onClick: () => closeForm() });
    const formActs = ui.actions();
    formActs.append(saveBtn, cancelBtn);
    form.append(
      ui.h('div', 'gsv-detail', t.requiredHint),
      ui.field(t.voiceName, fName),
      ui.field(t.voiceAudio, fAudio),
      audioCurrent,
      audioError,
      ui.field(t.voiceTextRequired, fText),
      textError,
      ui.field(t.gptWeightOpt, gptField.el),
      ui.field(t.sovitsWeightOpt, sovitsField.el),
      ui.h('div', 'gsv-detail', t.weightDragHint),
      weightsError,
      formError,
      formActs,
    );
    sec.append(ui.h('div', 'gsv-detail', `${t.customVoices} · ${t.customVoicesHint}`), list, addBtn, form);
    localCard.body.append(sec);

    // ---- 情绪：跟随当前音色；预设只读，自定义可增删改；最下面一行是「模型自主判断情绪」
    const emotionCard = card('voices-emotions', t.emotionsTitle, t.emotionsHint);
    let editingEmotionId: string | null = null;
    let emotionVoiceId = '';
    const emotionNote = ui.h('div', 'gsv-detail');
    const emotionList = ui.h('div');
    const emotionAddBtn = ui.button(t.emotionAdd, { variant: 'primary', size: 'sm', onClick: () => openEmotionForm(null) });
    const emotionForm = ui.h('div');
    emotionForm.hidden = true;
    const eName = ui.input({ placeholder: t.emotionNamePh });
    const eAudio = ui.input({});
    eAudio.type = 'file';
    eAudio.accept = '.wav,audio/wav';
    const eText = ui.textarea({});
    eText.rows = 2;
    const eError = ui.h('div', 'gsv-detail gsv-bad');
    eError.hidden = true;
    const eAudioCurrent = ui.h('div', 'gsv-detail');
    eAudioCurrent.hidden = true;
    const eSave = ui.button(t.emotionSave, { variant: 'primary', size: 'sm', onClick: () => void saveEmotion() });
    const eCancel = ui.button(t.cancelAdd, { size: 'sm', onClick: () => closeEmotionForm() });
    const eActs = ui.actions();
    eActs.append(eSave, eCancel);
    emotionForm.append(
      ui.field(t.emotionName, eName),
      ui.field(t.emotionAudio, eAudio),
      eAudioCurrent,
      ui.field(t.emotionText, eText),
      ui.h('div', 'gsv-detail', t.emotionFilenameHint),
      eError,
      eActs,
    );
    const emotionAddRow = ui.h('div', 'gsv-emotion-add');
    emotionAddRow.append(emotionAddBtn);
    const emotionAuto = ui.checkbox(t.emotionAuto, { onChange: (checked) => void call('setEmotionAuto', [checked]) });
    const emotionAutoRow = ui.h('div', 'gsv-emotion-auto');
    emotionAutoRow.append(emotionAuto.el);
    const emotionAutoNote = ui.h('div', 'gsv-detail');
    emotionCard.body.append(emotionNote, emotionList, emotionAddRow, emotionForm, emotionAutoRow, emotionAutoNote);

    // ---- SoftVoice 音色管理：沿用 GPT-SoVITS 本地音色卡那套（列表 + 使用/删除 + 添加表单）
    const sfVoiceCard = card('voices-softvoice', t.sfTitle, t.sfVoiceManageHint);
    sfVoiceCard.el.hidden = true;
    const sfVoiceCardNote = ui.h('div', 'gsv-detail');
    const sfVoiceList = ui.h('div');
    const sfAddBtn = ui.button(t.addVoice, { variant: 'primary', size: 'sm', onClick: () => openSfForm() });
    const sfImportBox = ui.h('div', 'gsv-cfg');
    const sfImportInput = ui.input({});
    sfImportInput.type = 'file';
    sfImportInput.accept = '.zip,application/zip';
    const sfImportBtn = ui.button(t.sfImportBtn, { size: 'sm', onClick: () => void importSfZip() });
    const sfImportActs = ui.actions();
    sfImportActs.append(ui.h('span', 'gsv-detail', t.sfImportZip), sfImportInput, sfImportBtn);
    const sfImportStatus = ui.h('div', 'gsv-detail');
    sfImportBox.append(sfImportActs, sfImportStatus);
    const sfForm = ui.h('div');
    sfForm.hidden = true;
    const sfWav = ui.input({});
    sfWav.type = 'file';
    sfWav.accept = '.wav,audio/wav';
    const sfName = ui.input({ placeholder: t.sfCreateNamePh });
    const sfText = ui.textarea({ placeholder: t.sfCreateTextPh });
    sfText.rows = 2;
    const sfId = ui.input({ placeholder: t.sfCreateIdPh });
    const sfError = ui.h('div', 'gsv-detail gsv-bad');
    sfError.hidden = true;
    const sfSaveBtn = ui.button(t.sfCreateBtn, { variant: 'primary', size: 'sm', onClick: () => void saveSfVoice() });
    const sfCancelBtn = ui.button(t.cancelAdd, { size: 'sm', onClick: () => closeSfForm() });
    const sfFormActs = ui.actions();
    sfFormActs.append(sfSaveBtn, sfCancelBtn);
    sfForm.append(
      ui.h('div', 'gsv-detail', t.sfCreateTitle),
      ui.field(t.sfCreateName, sfName),
      ui.field(t.sfCreateWav, sfWav),
      ui.field(t.sfCreateText, sfText),
      ui.h('div', 'gsv-detail', t.emotionFilenameHint),
      ui.field(t.sfCreateId, sfId),
      sfError,
      sfFormActs,
      ui.h('div', 'gsv-detail gsv-warn', t.sfVoiceHint),
    );
    sfVoiceCard.body.append(sfVoiceCardNote, sfVoiceList, sfAddBtn, sfImportBox, sfForm);

    async function fileBase64(file: File): Promise<string> {
      const buf = new Uint8Array(await file.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      return btoa(bin);
    }

    /** 拖拽 WAV 到文件框或它所在的字段上；台本为空时自动填文件名（不含扩展名）。 */
    const droppedFiles = new WeakMap<HTMLInputElement, File>();
    const pickedFile = (input: HTMLInputElement): File | undefined => input.files?.[0] ?? droppedFiles.get(input);
    function wireWavDrop(input: HTMLInputElement, target: HTMLTextAreaElement): void {
      const fill = (file?: File): void => {
        if (file && !target.value.trim()) target.value = file.name.replace(/\.[^.]+$/, '');
      };
      input.addEventListener('change', () => {
        droppedFiles.delete(input);
        fill(input.files?.[0]);
      });
      const zone = input.parentElement ?? input;
      zone.addEventListener('dragover', (event) => { event.preventDefault(); });
      zone.addEventListener('drop', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const file = event.dataTransfer?.files?.[0];
        if (!file) return;
        droppedFiles.set(input, file);
        try {
          const dt = new DataTransfer();
          dt.items.add(file);
          input.files = dt.files;
        } catch { /* 浏览器不允许写 input.files 时，保存阶段用 droppedFiles 兜底 */ }
        fill(file);
      });
    }
    const showSfError = (text: string): void => { sfError.textContent = text; sfError.hidden = !text; };
    function openSfForm(): void {
      sfName.value = '';
      sfWav.value = '';
      droppedFiles.delete(sfWav);
      sfText.value = '';
      sfId.value = '';
      showSfError('');
      sfForm.hidden = false;
      sfAddBtn.hidden = true;
      sfImportBox.hidden = true;
      msg.textContent = '';
      msg.classList.remove('bad');
    }
    function closeSfForm(): void {
      sfForm.hidden = true;
      sfAddBtn.hidden = false;
      sfImportBox.hidden = false;
      sfWav.value = '';
      droppedFiles.delete(sfWav);
      showSfError('');
    }
    async function saveSfVoice(): Promise<void> {
      const file = pickedFile(sfWav);
      if (!file) { showSfError(t.sfCreateWav); return; }
      try {
        const b64 = await fileBase64(file);
        const ok = await call('softvoiceCreate', [b64, sfName.value, sfText.value, sfId.value], showSfError);
        if (ok) closeSfForm();
      } catch (err) {
        showSfError(errText(err));
      }
    }
    async function uploadSfZip(file: File): Promise<void> {
      sfImportStatus.classList.remove('gsv-bad');
      if (!file.name.toLowerCase().endsWith('.zip')) {
        sfImportStatus.textContent = t.sfImportZip;
        sfImportStatus.classList.add('gsv-bad');
        return;
      }
      try {
        const b64 = await fileBase64(file);
        const ok = await call('softvoiceImport', [file.name, b64], (text) => {
          sfImportStatus.textContent = text;
          sfImportStatus.classList.add('gsv-bad');
        });
        if (ok) {
          sfImportInput.value = '';
          sfImportStatus.textContent = '';
          sfImportStatus.classList.remove('gsv-bad');
        }
      } catch (err) {
        sfImportStatus.textContent = errText(err);
        sfImportStatus.classList.add('gsv-bad');
      }
    }
    async function importSfZip(): Promise<void> {
      const file = sfImportInput.files?.[0];
      if (!file) {
        sfImportStatus.textContent = t.sfImportZip;
        sfImportStatus.classList.add('gsv-bad');
        return;
      }
      await uploadSfZip(file);
    }
    sfImportBox.addEventListener('dragover', (event) => { event.preventDefault(); });
    sfImportBox.addEventListener('drop', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const file = event.dataTransfer?.files?.[0];
      if (file) void uploadSfZip(file);
    });

    wireWavDrop(fAudio, fText);
    wireWavDrop(eAudio, eText);
    wireWavDrop(sfWav, sfText);

    function openForm(v: PanelState['voices'][number] | null): void {
      editingId = v?.id ?? null;
      fName.value = v?.name ?? '';
      fAudio.value = '';
      droppedFiles.delete(fAudio);
      fText.value = v?.text ?? '';
      gptField.set(v?.weights.gpt ?? '');
      sovitsField.set(v?.weights.sovits ?? '');
      audioCurrent.textContent = v?.audio ? t.currentAudio(baseName(v.audio)) : '';
      audioCurrent.hidden = !v?.audio;
      saveBtn.textContent = v ? t.saveVoice : t.confirmAdd;
      form.hidden = false;
      addBtn.hidden = true;
      clearFormErrors();
      msg.textContent = t.requiredHint;
      msg.classList.remove('bad');
    }

    function closeForm(): void {
      editingId = null;
      form.hidden = true;
      addBtn.hidden = false;
      fAudio.value = '';
      droppedFiles.delete(fAudio);
      audioCurrent.hidden = true;
      audioCurrent.textContent = '';
      clearFormErrors();
      msg.textContent = '';
    }

    async function save(): Promise<void> {
      const f = pickedFile(fAudio);
      const pairOk = !!gptField.get().trim() === !!sovitsField.get().trim();
      clearFormErrors();
      // 缺什么就把红字放在对应输入框下面，不再只往页面底部丢一句。
      let bad = false;
      if (!f && !editingId) { setFieldError(audioError, t.incompleteAudio); bad = true; }
      if (!fText.value.trim()) { setFieldError(textError, t.incompleteText); bad = true; }
      if (!pairOk) { setFieldError(weightsError, t.incompleteWeights); bad = true; }
      if (bad) return;
      let b64 = '';
      if (f) b64 = await fileBase64(f);
      const ok = editingId
        ? await call('update', [editingId, fName.value, b64, fText.value, gptField.get().trim(), sovitsField.get().trim()], showFormError)
        : await call('add', [fName.value, f!.name, b64, fText.value, gptField.get().trim(), sovitsField.get().trim()], showFormError);
      if (ok) closeForm();
    }

    function openEmotionForm(e: PanelState['emotions'][number] | null): void {
      editingEmotionId = e?.id ?? null;
      emotionVoiceId = state?.engine === 'local' && state?.localBackend === 'softvoice'
        ? (state.softvoice.voiceKey || 'builtin')
        : state?.voice?.preset ?? '';
      eName.value = e?.name ?? '';
      eAudio.value = '';
      droppedFiles.delete(eAudio);
      eText.value = e?.text ?? '';
      eAudioCurrent.textContent = e?.audio ? t.currentAudio(baseName(e.audio)) : '';
      eAudioCurrent.hidden = !e?.audio;
      eError.textContent = '';
      eError.hidden = true;
      eSave.textContent = e ? t.emotionSave : t.emotionAdd;
      emotionForm.hidden = false;
      emotionAddBtn.hidden = true;
    }

    function closeEmotionForm(): void {
      editingEmotionId = null;
      emotionVoiceId = '';
      emotionForm.hidden = true;
      emotionAddBtn.hidden = false;
      eAudio.value = '';
      droppedFiles.delete(eAudio);
      eAudioCurrent.hidden = true;
      eAudioCurrent.textContent = '';
      eError.textContent = '';
      eError.hidden = true;
    }

    async function saveEmotion(): Promise<void> {
      const f = pickedFile(eAudio);
      if (!editingEmotionId && !f) { eError.textContent = t.incompleteAudio; eError.hidden = false; return; }
      if (!eText.value.trim()) { eError.textContent = t.incompleteText; eError.hidden = false; return; }
      let b64 = '';
      if (f) b64 = await fileBase64(f);
      const show = (text: string): void => { eError.textContent = text; eError.hidden = !text; };
      const voiceId = emotionVoiceId;
      const ok = editingEmotionId
        ? await call('emotionUpdate', [editingEmotionId, eName.value, b64, eText.value], show)
        : await call('emotionAdd', [voiceId, eName.value, b64, eText.value], show);
      if (ok) closeEmotionForm();
    }

    function renderEmotions(s: PanelState): void {
      const sfActive = s.engine === 'local' && s.localBackend === 'softvoice';
      const showEmotions = s.engine === 'local';
      emotionCard.el.hidden = !showEmotions;
      if (!showEmotions) return;
      const sfPortable = sfActive && s.softvoice.runtime?.speechOnly === true;
      const currentId = sfActive
        ? (sfPortable ? '' : (s.softvoice.voiceKey || 'builtin'))
        : s.voice?.preset ?? s.voices.find((v) => v.selected)?.id ?? '';
      // 表单开着时切了音色：关掉，免得把 A 音色的情绪存到 B 上。
      if (!emotionForm.hidden && emotionVoiceId !== currentId) closeEmotionForm();
      const custom = sfActive ? (!sfPortable && !!currentId) : (!!currentId && s.voices.some((v) => v.id === currentId));
      const preset = !sfActive && !!currentId && isPreset(currentId);
      const selectedEmotion = sfActive ? s.softvoice.emotion : s.voice?.emotion;
      emotionNote.textContent = sfActive
        ? (sfPortable ? t.sfPortableEmotionLimit : (s.emotions.length ? t.sfEmotionHint : t.emotionsEmpty))
        : (!currentId ? t.emotionNeedCustom
          : preset ? t.emotionsPreset
            : s.emotions.length ? '' : t.emotionsEmpty);
      // 自动判断打开时也可以继续添加情绪；只有不可编辑的音色或表单已打开时才隐藏添加按钮。
      emotionAddBtn.hidden = !custom || !emotionForm.hidden;
      emotionAddBtn.disabled = s.emotions.length >= s.emotionBudget.limit;
      emotionList.replaceChildren();
      for (const e of s.emotions) {
        const line = ui.h('div', 'gsv-row');
        const pill = ui.h('span', 'gsv-pill');
        const detail = ui.h('span', 'gsv-detail', `${baseName(e.audio)} · ${e.text.slice(0, 24) || t.voiceText}`);
        const acts = ui.h('span', 'gsv-acts');
        line.append(ui.h('span', 'gsv-name', e.name), pill, detail, acts);
        emotionList.append(line);
        const selected = !s.emotionAuto && selectedEmotion === e.id;
        setPill(pill, selected ? t.emotionUsing : '', selected ? 'on' : 'off');
        if (!s.emotionAuto && !selected) acts.append(ui.button(t.emotionUse, { size: 'sm', onClick: () => void call('useEmotion', [e.id]) }));
        acts.append(ui.button(t.emotionPreview, { size: 'sm', onClick: () => void call('previewEmotion', [e.id, t.testText]) }));
        if (e.editable) {
          acts.append(
            ui.button(t.edit, { size: 'sm', onClick: () => openEmotionForm(e) }),
            ui.button(t.remove, { size: 'sm', onClick: () => void call('emotionRemove', [e.id]) }),
          );
        }
      }
      if (custom && !s.emotionAuto && s.emotions.length) {
        // 手动选过情绪后要能选回「不带情绪」的基础参考；以前只能在删除情绪时被动回到默认。
        const line = ui.h('div', 'gsv-row');
        const pill = ui.h('span', 'gsv-pill');
        const acts = ui.h('span', 'gsv-acts');
        const selected = !selectedEmotion;
        line.append(ui.h('span', 'gsv-name', t.emotionBase), pill, ui.h('span', 'gsv-detail', t.emotionBaseHint), acts);
        emotionList.append(line);
        setPill(pill, selected ? t.emotionUsing : '', selected ? 'on' : 'off');
        if (!selected) acts.append(ui.button(t.emotionUse, { size: 'sm', onClick: () => void call('useEmotion', ['']) }));
      }
      if (preset && !s.emotions.length) emotionList.append(ui.h('div', 'gsv-detail', t.emotionsPresetNone));
      emotionAuto.setChecked(s.emotionAuto);
      // 换到没有情绪的音色时仍要能取消勾选（也允许先勾着，随后添加情绪）；不能因为当前没有情绪就锁死。
      emotionAuto.input.disabled = false;
      emotionAutoNote.textContent = !s.emotions.length
        ? t.emotionAutoNeeds
        : (s.emotionBudget.used > s.emotionBudget.limit ? t.emotionBudget(s.emotionBudget.used) : '');
    }

    // ---- L1 云端：连接参数、密钥、音色清单
    const cloudCard = card('voices-cloud', t.cloudGroup, t.cloudGroupDesc);
    const cloudStatus = ui.h('div', 'gsv-detail');
    const autoVoicesNote = ui.h('div', 'gsv-detail');
    const cloudPresetNote = ui.h('div', 'gsv-detail gsv-warn');
    const cloudErrorNote = ui.h('div', 'gsv-detail gsv-bad');
    const cloudVolcNote = ui.h('div', 'gsv-detail gsv-warn');
    const cloudKeyMismatchNote = ui.h('div', 'gsv-detail gsv-warn');
    const cloudFields = ui.h('div', 'gsv-cfg');
    cloudFields.style.display = 'grid';
    cloudFields.style.gridTemplateColumns = 'repeat(2, minmax(9em, 1fr))';
    cloudFields.style.gap = '.6em';
    // 每个字段下带一行小字：必填的说明格式，可不填的说明默认值与留空行为。
    const withHint = (label: string, control: HTMLElement, hint: string): HTMLElement => {
      const box = ui.h('div');
      box.append(ui.field(label, control), ui.h('div', 'gsv-detail', hint));
      return box;
    };
    // 顶部厂商选择：选中哪家就只显示该家要填的字段，默认值由服务端填好。
    const providerSel = ui.select({ onChange: (v) => void call('setCloudField', ['cloudProvider', v]) });
    for (const p of listedCloudProviders()) {
      const option = ui.h('option', null, `${p.name}${p.status === 'unsupported' ? t.cloudProviderUnsupportedTag : ''}`);
      option.value = p.id;
      providerSel.append(option);
    }
    const providerRow = withHint(t.cloudProvider, providerSel, t.cloudProviderHint);
    providerRow.style.gridColumn = '1 / -1';
    const cloudProviderNote = ui.h('div', 'gsv-detail gsv-warn');
    // 旧配置存过暂不开放的厂商：说明已回退，地址/模型/音色/密钥都没动。
    const cloudFallbackNote = ui.h('div', 'gsv-detail gsv-warn');
    const fBase = ui.input({ placeholder: 'https://api.openai.com/v1', onChange: (v) => void call('setCloudField', ['cloudBaseUrl', v]) });
    const fModel = ui.input({ placeholder: 'tts-1', onChange: (v) => void call('setCloudField', ['cloudModel', v]) });
    // 浏览器历史自动填充会和 datalist 候选项叠成两层下拉，单行输入一律关掉自动填充。
    fModel.setAttribute('autocomplete', 'off');
    // Breeze 改用原生下拉选模型：datalist 仍会和浏览器自动填充叠出两层菜单。
    const fBreezeModel = ui.select({ onChange: (v) => void call('setCloudField', ['cloudModel', v]) });
    let breezeModelSig = '';
    const syncBreezeModels = (model: string): void => {
      const value = model === 'tts-1' ? '' : model;
      const custom = value && !(BREEZE_MODEL_IDS as readonly string[]).includes(value) ? value : '';
      const sig = `${t.cloudModelAuto}\u0000${t.cloudModelZhEnTag}\u0000${custom}`;
      if (sig !== breezeModelSig) {
        breezeModelSig = sig;
        fBreezeModel.replaceChildren();
        fBreezeModel.append(new Option(t.cloudModelAuto, ''));
        for (const id of BREEZE_MODEL_IDS) {
          const suffix = id === 'breeze-tts-2-multilingual' ? '' : t.cloudModelZhEnTag;
          fBreezeModel.append(new Option(`${id}${suffix}`, id));
        }
        if (custom) fBreezeModel.append(new Option(custom, custom));
      }
      fBreezeModel.value = value;
    };
    const fRegion = ui.input({ placeholder: 'eastus', onChange: (v) => void call('setCloudField', ['cloudRegion', v]) });
    const fGroup = ui.input({ onChange: (v) => void call('setCloudField', ['cloudGroupId', v]) });
    const fAppId = ui.input({ onChange: (v) => void call('setCloudField', ['cloudAppId', v]) });
    const fCluster = ui.input({
      placeholder: VOLCENGINE_CLUSTERS.map((c) => c.id).join(' / '),
      onChange: (v) => void call('setCloudField', ['cloudCluster', v]),
    });
    const clusterList = document.createElement('datalist');
    clusterList.id = 'gsv-volc-clusters';
    for (const c of VOLCENGINE_CLUSTERS) clusterList.append(new Option(t[c.labelKey], c.id));
    fCluster.setAttribute('list', clusterList.id);
    fCluster.setAttribute('autocomplete', 'off');
    const fVoice = ui.select({ onChange: (v) => void call('setCloudField', ['cloudVoiceId', v]) });
    const fInstructions = ui.textarea({ placeholder: t.cloudInstructionsPh, rows: 3, onChange: (v: string) => void call('setCloudField', ['cloudInstructions', v]) });
    fInstructions.maxLength = 1000;
    const fTimeout = ui.input({ type: 'number', onChange: (v) => void call('setCloudField', ['cloudTimeoutMs', Number(v)]) });
    fTimeout.min = '5000';
    fTimeout.max = '300000';
    fTimeout.step = '1000';
    const baseRow = withHint(t.cloudBase, fBase, t.cloudBaseHint);
    const modelRow = ui.h('div');
    const modelHint = ui.h('div', 'gsv-detail', t.cloudModelHint);
    const modelControl = ui.h('div');
    modelControl.append(fModel, fBreezeModel);
    modelRow.append(ui.field(t.cloudModel, modelControl), modelHint);
    const regionRow = withHint(t.cloudRegion, fRegion, t.cloudRegionHint);
    const groupRow = withHint(t.cloudGroupId, fGroup, t.cloudGroupIdHint);
    const appIdRow = withHint(t.cloudAppId, fAppId, t.cloudAppIdHint);
    const clusterRow = withHint(t.cloudCluster, fCluster, t.cloudClusterHint);
    const instructionsRow = withHint(t.cloudInstructions, fInstructions, t.cloudInstructionsHint);
    instructionsRow.style.gridColumn = '1 / -1';
    clusterRow.append(clusterList);
    regionRow.hidden = true;
    groupRow.hidden = true;
    appIdRow.hidden = true;
    clusterRow.hidden = true;
    instructionsRow.hidden = true;
    cloudFields.append(
      providerRow,
      baseRow,
      modelRow,
      regionRow,
      groupRow,
      appIdRow,
      clusterRow,
      withHint(t.cloudVoice, fVoice, t.cloudVoiceHint),
      instructionsRow,
      withHint(t.cloudTimeout, fTimeout, t.cloudTimeoutHint),
    );

    const keyInput = ui.input({ type: 'password', placeholder: t.cloudKeyPh });
    const keySave = ui.button(t.cloudKeySave, { variant: 'primary', size: 'sm', onClick: () => void saveKey() });
    const keyClear = ui.button(t.cloudKeyClear, { size: 'sm', onClick: () => void clearKey() });
    const keyActs = ui.actions();
    keyActs.append(keySave, keyClear);
    const keyNote = ui.h('span', 'gsv-detail');
    const keyHint = ui.h('div', 'gsv-detail', t.cloudKeyHint);
    const keyBox = ui.h('div', 'gsv-cfg');
    keyBox.append(ui.field(t.cloudKey, keyInput), ui.h('div', 'gsv-detail', t.cloudKeyRequired), keyActs, keyNote, keyHint);

    const cloudList = ui.h('div');
    const cloudRefresh = ui.button(t.cloudVoicesRefresh, { size: 'sm', onClick: () => void refreshCloudVoices() });
    const cloudSearch = ui.input({ placeholder: t.cloudVoicesSearchPh });
    // 关键词即时生效：输入就按名称/id 过滤当前清单，不必等拉取；翻页回到第 1 页。
    cloudSearch.addEventListener('input', () => {
      cloudPage = 1;
      if (state) renderCloud(state);
    });
    const cloudPull = ui.h('div');
    cloudPull.append(
      ui.field(t.cloudVoicesSearch, cloudSearch),
      ui.h('div', 'gsv-detail', t.cloudVoicesSearchHint),
    );
    const cloudUseNote = ui.h('div', 'gsv-detail', t.cloudUseHint);
    const cloudListTitle = ui.h('div', 'gsv-detail', `${t.cloudVoicesList} · ${t.cloudWavOnly}`);
    // 语种只做展示：真正的控件在「台词与翻译」卡里。
    const cloudPager = ui.actions();
    const cloudPrev = ui.button(t.cloudPrev, { size: 'sm', onClick: () => { cloudPage = Math.max(1, cloudPage - 1); if (state) renderCloud(state); } });
    const cloudNext = ui.button(t.cloudNext, { size: 'sm', onClick: () => { cloudPage += 1; if (state) renderCloud(state); } });
    const cloudPageLabel = ui.h('span', 'gsv-detail');
    const cloudJump = ui.button(t.cloudJumpSelected, { size: 'sm', onClick: () => { cloudPage = cloudSelectedPage; if (state) renderCloud(state); } });
    cloudPager.append(cloudPrev, cloudPageLabel, cloudNext, cloudJump);
    // 收起/展开只重绘本地面板，不写配置、不发请求。
    const cloudCollapse = ui.button(t.cloudListHide, { size: 'sm', onClick: () => { cloudCollapsed = true; if (state) renderCloud(state); } });
    const cloudListActs = ui.actions();
    cloudListActs.append(cloudCollapse);
    const cloudCollapsedText = ui.h('span', 'gsv-detail');
    const cloudExpand = ui.button(t.cloudListShow, { size: 'sm', onClick: () => { cloudCollapsed = false; if (state) renderCloud(state); } });
    const cloudCollapsedNote = ui.actions();
    cloudCollapsedNote.append(cloudCollapsedText, cloudExpand);
    // 只有厂商档案里没有「列音色」能力时才出现；有清单的厂商靠拉取 + 「使用」。
    const cloudManualInput = ui.input({ placeholder: t.cloudVoiceIdPh });
    const cloudManualSave = ui.button(t.cloudVoiceSave, { variant: 'primary', size: 'sm', onClick: () => void saveManualVoice() });
    cloudManualSave.disabled = true;
    cloudManualInput.addEventListener('input', () => {
      cloudManualSave.textContent = t.cloudVoiceSave;
      cloudManualSave.disabled = cloudManualSaveDisabled(cloudManualInput.value);
    });
    const cloudManual = ui.actions();
    cloudManual.append(ui.h('span', 'gsv-detail', t.cloudVoiceId), cloudManualInput, cloudManualSave);
    const cloudRefreshActs = ui.actions();
    cloudRefreshActs.append(cloudRefresh);

    async function saveManualVoice(): Promise<void> {
      const id = cloudManualInput.value.trim();
      if (cloudManualSaveDisabled(cloudManualInput.value)) return;
      cloudManualSave.disabled = true;
      cloudManualSave.textContent = t.cloudVoiceSaving;
      // 复用「使用」：写入 cloudVoiceId、并入清单并立刻选中。
      const ok = await call('useCloudVoice', [id, id]);
      if (ok) {
        cloudManualInput.value = '';
        cloudManualSave.textContent = t.saved;
        return;
      }
      cloudManualSave.textContent = t.cloudVoiceSave;
      cloudManualSave.disabled = cloudManualSaveDisabled(cloudManualInput.value);
    }

    cloudCard.body.append(
      cloudStatus,
      autoVoicesNote,
      cloudProviderNote,
      cloudFallbackNote,
      cloudPresetNote,
      cloudErrorNote,
      cloudVolcNote,
      cloudKeyMismatchNote,
      cloudFields,
      keyBox,
      cloudListTitle,
      cloudList,
      cloudPager,
      cloudListActs,
      cloudCollapsedNote,
      cloudManual,
      cloudUseNote,
      cloudPull,
      cloudRefreshActs,
    );

    async function saveKey(): Promise<void> {
      const value = keyInput.value.trim();
      const current = state?.cloud.keyMask ?? '';
      // 留空或把掩码原样提交：都当作「不修改」，避免把展示用的掩码存成真密钥。
      if (!value || value === current) {
        msg.textContent = t.cloudKeyUnchanged;
        msg.classList.remove('bad');
        return;
      }
      if (await call('saveCloudKey', [value])) {
        keyInput.value = '';
        msg.textContent = t.cloudKeySaved(state?.cloud.keyMask ?? '');
      }
    }

    async function clearKey(): Promise<void> {
      if (!(await ui.confirm({ title: t.cloudKeyClear, body: t.cloudKeyClearConfirm }))) return;
      if (await call('clearCloudKey')) msg.textContent = t.cloudKeyCleared;
    }

    /** 拉取清单：输入框里刚填的密钥先保存再拉；按钮与提示行全程可见（拉取中 / 成功几条 / 失败原因）。 */
    let refreshing = false;
    async function refreshCloudVoices(): Promise<void> {
      if (refreshing) return;
      refreshing = true;
      // 点拉取就展开清单，拉取成功后继续保持展开。
      cloudCollapsed = false;
      if (state) renderCloud(state);
      cloudRefresh.disabled = true;
      cloudRefresh.textContent = t.cloudVoicesRefreshing;
      msg.textContent = t.cloudVoicesRefreshing;
      msg.classList.remove('bad');
      try {
        const typed = keyInput.value.trim();
        if (typed && typed !== (state?.cloud.keyMask ?? '')) {
          if (!(await call('saveCloudKey', [typed]))) return;
          keyInput.value = '';
        }
        await call('refreshCloudVoices', [cloudSearch.value.trim()]);
      } finally {
        refreshing = false;
        cloudRefresh.disabled = false;
        cloudRefresh.textContent = t.cloudVoicesRefresh;
      }
    }

    const setPill = (el: HTMLElement, label: string, tone: 'on' | 'off' | 'bad'): void => {
      el.textContent = label;
      el.dataset.tone = tone;
    };

    function renderList(s: PanelState): void {
      list.textContent = '';
      if (!s.voices.length) { list.append(ui.h('div', 'gsv-detail', t.noVoice)); return; }
      for (const v of s.voices) {
        const line = ui.h('div', 'gsv-row');
        const name = ui.h('span', 'gsv-name', v.name);
        const pill = ui.h('span', 'gsv-pill');
        const detail = ui.h('span', 'gsv-detail', `${v.audio ? baseName(v.audio) : t.noVoice} · ${v.text.slice(0, 24) || t.voiceText}${v.weights.gpt ? ` · ${t.trainedOwn}` : ''}${v.emotionCount ? ` · ${t.emotionsCount(v.emotionCount)}` : ''}`);
        const acts = ui.h('span', 'gsv-acts');
        line.append(name, pill, detail, acts);
        list.append(line);
        setPill(pill, v.selected ? t.using : '', v.selected ? 'on' : 'off');
        if (!v.selected) acts.append(ui.button(t.use, { size: 'sm', onClick: () => void call('use', [v.id]) }));
        acts.append(
          ui.button(t.edit, { size: 'sm', onClick: () => openForm(v) }),
          ui.button(t.remove, { size: 'sm', onClick: () => void call('remove', [v.id]) }),
        );
      }
    }

    function renderSfVoices(s: PanelState): void {
      const softvoice = s.engine === 'local' && s.localBackend === 'softvoice';
      sfVoiceCard.el.hidden = !softvoice;
      if (!softvoice) return;
      const sf = s.softvoice;
      const busy = sf.switching || !sf.platformSupported;
      const activePortable = sf.runtime?.speechOnly === true;
      const currentKey = sf.voiceKey || 'builtin';
      sfVoiceCardNote.textContent = sf.switching ? t.sfSwitching : (sf.lastSwitchError ?? (activePortable ? t.sfPortableVoiceLimit : ''));
      sfVoiceCardNote.classList.toggle('gsv-bad', !!sf.lastSwitchError && !sf.switching);
      sfAddBtn.hidden = !sfForm.hidden;
      sfAddBtn.disabled = busy;
      sfImportBox.hidden = !sfForm.hidden;
      sfImportInput.disabled = busy;
      sfImportBtn.disabled = busy;
      sfWav.disabled = busy;
      sfName.disabled = busy;
      sfText.disabled = busy;
      sfId.disabled = busy;
      sfSaveBtn.disabled = busy;
      sfVoiceList.replaceChildren();
      const addRow = (key: string, name: string, detail: string, valid: boolean, problem?: string | null, removable = key !== 'builtin'): void => {
        const line = ui.h('div', 'gsv-row');
        const pill = ui.h('span', 'gsv-pill');
        const acts = ui.h('span', 'gsv-acts');
        line.append(ui.h('span', 'gsv-name', name), pill, ui.h('span', 'gsv-detail', problem ? `${detail} · ${problem}` : detail), acts);
        sfVoiceList.append(line);
        const current = currentKey === key;
        if (!valid) setPill(pill, t.sfVoiceInvalid, 'bad');
        else setPill(pill, current ? t.using : '', current ? 'on' : 'off');
        if (!current) {
          const useBtn = ui.button(t.use, { size: 'sm', onClick: () => { useBtn.disabled = true; void call('softvoiceUseVoice', [key]); } });
          useBtn.disabled = busy || !valid || (activePortable && key !== 'builtin');
          acts.append(useBtn);
        }
        if (removable) {
          const rmBtn = ui.button(t.remove, {
            size: 'sm',
            onClick: () => { rmBtn.disabled = true; void call('softvoiceRemoveVoice', [key]); },
          });
          rmBtn.disabled = busy || current;
          acts.append(rmBtn);
        }
      };
      addRow('builtin', t.sfBuiltin, 'soft-child-design-2', true, null, false);
      for (const v of sf.presets) {
        addRow(v.key, v.name || v.id, `${t.sfPresetTag} · ${v.id} · ${v.duration.toFixed(1)}s`, v.valid, v.problem, false);
      }
      for (const v of sf.voices) {
        addRow(v.key, v.name || v.id, `${v.id} · ${v.duration.toFixed(1)}s${v.frames ? ` · ${v.frames} 帧` : ''}`, v.valid, v.problem);
      }
      if (!sf.presets.length && !sf.voices.length) sfVoiceList.append(ui.h('div', 'gsv-detail', t.sfVoiceEmpty));
    }

    function renderCloud(s: PanelState): void {
      const c = s.cloud;
      // 没选引擎 / 不启用时两张卡都不显示，只留提示。
      const softvoice = s.engine === 'local' && s.localBackend === 'softvoice';
      unsetNote.hidden = s.engine !== null;
      disabledNote.hidden = s.engine !== 'none';
      localCard.el.hidden = s.engine !== 'local' || softvoice;
      cloudCard.el.hidden = s.engine !== 'cloud';
      // 台词设置对本地和云端都生效，选了引擎才显示；不启用时整组隐藏。
      speechCard.el.hidden = s.engine === null || s.engine === 'none';
      const bad = s.engine === 'cloud' || s.engine === 'none' || (s.engine === 'local' && s.localBackend === 'gsv-cpp') || softvoice ? null : s.mismatch;
      mismatchNote.hidden = !bad;
      if (bad) mismatchNote.textContent = t.modelMismatch(modelLabel(bad.want), modelLabel(bad.current));
      const summary = cloudSummary(s, t);
      const presetId = s.voice?.preset;
      localCard.note.textContent = presetId
        ? (isPreset(presetId) ? presetLabel(presetId, ctx.language) : (s.voices.find((v) => v.id === presetId)?.name ?? ''))
        : '';
      cloudCard.note.textContent = summary;
      cloudStatus.textContent = `${t.cloudStatus} · ${summary}`;
      // 默认清单是算出来的、不写盘；告诉用户这是为了「只填密钥就能用」，不是他手动配的。
      autoVoicesNote.hidden = !c.autoVoices;
      if (c.autoVoices) autoVoicesNote.textContent = t.cloudVoicesAuto;
      // 接口不是 OpenAI、却选了 OpenAI 官方音色：合成前就说清楚，别等厂商报错才发现。
      cloudPresetNote.hidden = !c.presetMismatch;
      if (c.presetMismatch) cloudPresetNote.textContent = t.cloudPresetNote(c.voiceId);
      // 上一次云端失败（例如厂商不认这个音色）也挂在卡片上；改了地址/模型/音色会自动清掉。
      cloudErrorNote.hidden = !s.lastError;
      if (s.lastError) cloudErrorNote.textContent = t.cloudLastError(s.lastError);
      // 厂商决定显示哪些输入框：Azure 用区域拼主机，不显示地址与模型；MiniMax 的 GroupId 可选。
      const spec = resolveCloudProvider(c.provider, c.baseUrl);
      if (providerSel.value !== spec.id) providerSel.value = spec.id;
      // 火山引擎的字段名和别家不同：密钥是 Access Token，voice 是 voice_type；
      // 2.0 音色在 V1 接口会 403，这里提前说清楚，别让用户以为是 appid 填错。
      cloudVolcNote.hidden = spec.id !== 'volcengine';
      if (spec.id === 'volcengine') {
        const missing: string[] = [];
        // seed-* 走 V3 时只认 X-Api-Key，appId 可以不填；V1 仍需要。
        if (!isVolcengineV3Cluster(c.cluster) && !(c.appId ?? '').trim()) missing.push('APP ID');
        if (!c.voiceId.trim()) missing.push('voice_type');
        cloudVolcNote.textContent = t.cloudVolcNote
          + (/_bigtts/i.test(c.voiceId) ? ` ${t.cloudVolc2Note}` : '')
          + (missing.length ? ` ${t.cloudVolcMissing(missing.join(' / '))}` : '');
        keyHint.textContent = `${t.cloudKeyHintVolc} ${t.cloudKeyHint}`;
        cloudManualInput.placeholder = 'zh_female_qingxin';
      } else {
        keyHint.textContent = t.cloudKeyHint;
        cloudManualInput.placeholder = t.cloudVoiceIdPh;
      }
      // 密钥是全局单份：从 Breeze 切到火山时不会自动换 key。用前缀做一次明显提示，
      // 避免把 brz_… 当火山 Access Token 一遍遍重试。
      const foreignKey = isForeignCloudKey(spec.id, c.keyMask);
      cloudKeyMismatchNote.hidden = !foreignKey;
      if (foreignKey) cloudKeyMismatchNote.textContent = t.cloudKeyForeign(spec.name);
      baseRow.hidden = !spec.showBaseUrl;
      modelRow.hidden = !spec.showModel;
      regionRow.hidden = !spec.extras.includes('region');
      groupRow.hidden = !spec.extras.includes('groupId');
      appIdRow.hidden = !spec.extras.includes('appId');
      clusterRow.hidden = !spec.extras.includes('cluster');
      const breeze = spec.id === 'breeze';
      fModel.hidden = breeze;
      fBreezeModel.hidden = !breeze;
      modelHint.textContent = breeze ? t.cloudModelHintBreeze : t.cloudModelHint;
      instructionsRow.hidden = !breeze;
      // 未支持的厂商：常驻一条说明，别让用户配完才发现发不出去。
      cloudProviderNote.hidden = spec.status === 'ok';
      if (spec.status !== 'ok') cloudProviderNote.textContent = t.cloudProviderNotes[spec.note ?? 'unverified'] ?? '';
      cloudFallbackNote.hidden = !c.providerFallback;
      if (c.providerFallback) cloudFallbackNote.textContent = t.cloudProviderUnlisted(cloudProvider(c.providerFallback).name);
      cloudRefresh.hidden = !c.canListVoices;
      cloudRefresh.disabled = !c.canListVoices || refreshing;
      // 首次拿到状态、或切了厂商才回填输入框，之后别每秒覆盖用户正在输入的值。
      if (!primed || spec.id !== primedProvider) {
        primed = true;
        primedProvider = spec.id;
        fBase.value = c.baseUrl;
        fModel.value = c.model;
        if (spec.id === 'breeze') syncBreezeModels(c.model);
        fRegion.value = c.region;
        fGroup.value = c.groupId;
        fAppId.value = c.appId;
        fCluster.value = c.cluster;
        fInstructions.value = c.instructions ?? '';
        fTimeout.value = String(c.timeoutMs);
        cloudSearch.value = '';
      }
      const sig = c.voices.map((v) => `${v.id}\u0000${v.name}\u0000${v.official ? 1 : 0}\u0000${v.personal ? 1 : 0}`).join('\u0001');
      if (sig !== voiceSig) {
        voiceSig = sig;
        fVoice.replaceChildren();
        if (c.voices.length) {
          for (const v of c.voices) {
            const option = ui.h('option', null, `${v.name && v.name !== v.id ? `${v.name} · ${v.id}` : v.id}${v.personal ? t.cloudPersonalTag : ''}${v.official ? t.cloudOfficialTag : ''}`);
            option.value = v.id;
            fVoice.append(option);
          }
        } else {
          const option = ui.h('option', null, t.cloudVoiceNone);
          option.value = '';
          fVoice.append(option);
        }
      }
      const current = c.voices.some((v) => v.id === c.voiceId) ? c.voiceId : (c.voices[0]?.id ?? '');
      if (document.activeElement !== fVoice) fVoice.value = current;
      keyInput.placeholder = c.keyMask
        ? t.cloudKeyPhSet(c.keyMask)
        : (spec.id === 'volcengine' ? t.cloudKeyPhVolc : t.cloudKeyPh);
      keyNote.textContent = c.keySet
        ? (c.keyMask ? t.cloudKeyMaskNote(c.keyMask) : t.cloudKeyUnreadable)
        : t.cloudKeyUnset;
      keyClear.disabled = !c.keySet;
      // 关键词在本地即时筛选显示清单；空关键词展示全部。
      const keyword = cloudSearch.value.trim();
      const shown = filterCloudVoicesByKeyword(c.voices, keyword);
      const pg = cloudVoicePage(shown, cloudPage, c.voiceId);
      const chrome = cloudListChrome(cloudCollapsed, pg.total, pg.pages);
      cloudPage = pg.page;
      cloudSelectedPage = pg.selectedPage;
      cloudListTitle.textContent = `${t.cloudVoicesList} · ${t.cloudWavOnly}${keyword ? ` · ${t.cloudVoicesMatched(pg.total, c.voices.length)}` : ''}`;
      // 收起时整块不渲染；展开时才重建行。
      cloudListTitle.hidden = !chrome.showList;
      cloudList.hidden = !chrome.showList;
      cloudList.replaceChildren();
      if (chrome.showList && !pg.total) {
        cloudList.append(ui.h('div', 'gsv-detail', keyword && c.voices.length ? t.cloudVoicesNoMatch(keyword, c.voices.length) : t.cloudVoicesEmpty));
      }
      for (const v of chrome.showList ? pg.items : []) {
        const line = ui.h('div', 'gsv-row');
        const pill = ui.h('span', 'gsv-pill');
        const acts = ui.h('span', 'gsv-acts');
        line.append(
          ui.h('span', 'gsv-name', `${v.name || v.id}${v.personal ? t.cloudPersonalTag : ''}${v.official ? t.cloudOfficialTag : ''}`),
          pill,
          ui.h('span', 'gsv-detail', v.name && v.name !== v.id ? v.id : ''),
          acts,
        );
        cloudList.append(line);
        const selected = v.id === c.voiceId;
        setPill(pill, selected ? t.using : '', selected ? 'on' : 'off');
        if (!selected) {
          const useBtn = ui.button(t.use, {
            size: 'sm',
            onClick: () => {
              if (useBtn.disabled) return;
              // 点击反馈：先禁用并改成「切换中…」，成功会被重绘替换，失败再恢复可点。
              useBtn.disabled = true;
              useBtn.textContent = t.cloudVoiceUsing;
              void call('useCloudVoice', [v.id, v.name || v.id]).then((ok) => {
                if (ok) return;
                useBtn.disabled = false;
                useBtn.textContent = t.use;
              });
            },
          });
          acts.append(useBtn);
        }
        acts.append(ui.button(t.remove, { size: 'sm', onClick: () => void call('setCloudVoices', [c.voices.filter((item) => item.id !== v.id)]) }));
      }
      // 分页只在多页时出现；翻页只改本地页码，不重新拉取、不动已选中的音色。
      cloudPager.hidden = !chrome.showPager;
      cloudPageLabel.textContent = t.cloudPageOf(pg.page, pg.pages);
      cloudPrev.disabled = pg.page <= 1;
      cloudNext.disabled = pg.page >= pg.pages;
      cloudJump.hidden = !pg.selectedPage || pg.selectedPage === pg.page;
      if (!cloudJump.hidden) cloudJump.textContent = t.cloudVoiceOnPage(pg.selectedPage);
      cloudListActs.hidden = !chrome.showCollapse;
      cloudCollapsedNote.hidden = !chrome.showSummary;
      cloudUseNote.hidden = !chrome.showList || !pg.total;
      // 手填入口只跟厂商的「列音色」能力走；切厂商即时生效，已存的 id 不动。
      cloudManual.hidden = !showManualVoiceEntry(c.canListVoices);
      if (chrome.showSummary) {
        const label = cloudVoiceLabel(c.voices, c.voiceId) || t.cloudVoiceNone;
        cloudCollapsedText.textContent = t.cloudListCollapsed(label);
      }
      for (const [id, pill] of presetPills) setPill(pill, s.voice?.preset === id ? t.using : '', s.voice?.preset === id ? 'on' : 'off');
    }

    function render(s: PanelState): void {
      state = s;
      pathWarn.hidden = !s.pathWarnings.length;
      pathWarn.textContent = s.pathWarnings.length ? pathWarningsText(s, t) : '';
      renderList(s);
      renderEmotions(s);
      renderSfVoices(s);
      renderCloud(s);
    }

    const refresh = async () => {
      try { render(await ctx.invoke<PanelState>('state')); } catch (err) { if (!state) msg.textContent = errText(err); }
    };
    void refresh();
    ctx.interval(() => void refresh(), 1000);

    ctx.root.append(pathWarn, mismatchNote, unsetNote, disabledNote, localCard.el, sfVoiceCard.el, emotionCard.el, cloudCard.el, speechCard.el, msg);
  },
};

/**
 * 「训练」面板：训练依赖、训练资源、训练 WebUI 三行状态，以及启动/停止与日志折叠。
 * 训练 WebUI 是运行时里的上游 `webui.py`，启动要读模型，慢；这里每 2 秒轮询一次状态。
 */
const trainPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    const { ui } = ctx;
    const t = panelText(ctx.language);
    const msg = ui.msgline();
    let state: TrainerState | null = null;
    let expanded = false;

    const call = async (method: string, args: unknown[] = []) => {
      msg.textContent = '';
      msg.classList.remove('bad');
      try {
        render(await ctx.invoke<TrainerState>(method, args));
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    };

    // ---- 状态三行
    const status = ui.section(t.trainPanel, t.trainPanelHint);
    const row = (name: string) => {
      const el = ui.h('div', 'gsv-row');
      const label = ui.h('span', 'gsv-name', name);
      const pill = ui.h('span', 'gsv-pill');
      const detail = ui.h('span', 'gsv-detail');
      const acts = ui.h('span', 'gsv-acts');
      el.append(label, pill, detail, acts);
      status.append(el);
      return { pill, detail, acts };
    };
    const depsRow = row(t.trainDeps), assetsRow = row(t.trainAssets), serverRow = row(t.trainServer);

    const installBtn = ui.button(t.trainInstallDeps, { size: 'sm', onClick: () => void call('installTrainer') });
    depsRow.acts.append(installBtn);
    const downloadBtn = ui.button(t.trainDownloadAssets, { size: 'sm', onClick: () => void call('downloadTrainerAssets') });
    assetsRow.acts.append(downloadBtn);
    const stopFirst = ui.checkbox(t.trainStopFirst, { checked: true });
    const startBtn = ui.button(t.trainStart, { variant: 'primary', size: 'sm', onClick: () => void call('startTrainer', [stopFirst.checked]) });
    const stopBtn = ui.button(t.stop, { size: 'sm', onClick: () => void call('stopTrainer') });
    const openBtn = ui.button(t.trainOpen, { size: 'sm', onClick: () => { const url = state?.url; if (url) window.open(url, '_blank', 'noopener'); } });
    serverRow.acts.append(stopFirst.el, startBtn, stopBtn, openBtn);

    // 首帧状态到位前先禁用/藏起，避免在未知状态上误点；首次成功 render 即解锁。
    installBtn.disabled = downloadBtn.disabled = openBtn.disabled = true;
    startBtn.hidden = stopBtn.hidden = stopFirst.el.hidden = true;

    status.append(ui.msgline(t.trainWarn, true));
    status.append(ui.h('div', 'gsv-detail', t.trainArtifactsTip));

    // 启动失败原因直接显示，不再只藏在折叠日志里；旁边给一个直达「安装训练依赖」的入口。
    const startErrorNote = ui.h('div', 'gsv-detail gsv-bad');
    const fixDepsBtn = ui.button(t.trainInstallDeps, { size: 'sm', onClick: () => void call('installTrainer') });
    const startErrorActs = ui.actions();
    startErrorActs.append(fixDepsBtn);
    startErrorNote.hidden = startErrorActs.hidden = true;
    status.append(startErrorNote, startErrorActs);

    const logLabel = ui.h('div', 'gsv-detail', t.trainLog);
    logLabel.hidden = true;
    const log = ui.h('pre', 'gsv-output');
    log.hidden = true;
    const logToggle = ui.button(t.trainLogToggle, {
      size: 'sm',
      onClick: () => {
        expanded = !expanded;
        logLabel.hidden = log.hidden = !expanded;
        if (expanded && state) log.textContent = state.logTail.join('\n');
      },
    });
    const logActs = ui.actions();
    logActs.append(logToggle);
    status.append(logActs, logLabel, log);

    const setPill = (el: HTMLElement, label: string, tone: 'on' | 'off' | 'warn') => {
      el.textContent = label;
      el.dataset.tone = tone;
    };

    function render(s: TrainerState): void {
      state = s;
      // 训练依赖
      if (s.deps === 'ready') setPill(depsRow.pill, t.trainDepsReady, 'on');
      else if (s.deps === 'installing') setPill(depsRow.pill, t.trainDepsInstalling, 'warn');
      else setPill(depsRow.pill, t.trainDepsMissing, 'off');
      depsRow.detail.textContent = s.depsError ?? '';
      installBtn.disabled = s.deps === 'installing';
      // 训练资源：就位几个/共几个 + 还缺多少 MB（失败原因一并显示）
      const have = s.assets.filter((a) => a.ready).length;
      const pendingBytes = s.assets.reduce((sum, a) => (a.ready ? sum : sum + a.bytes), 0);
      const parts = [t.trainAssetsCount(have, s.assets.length)];
      if (pendingBytes) parts.push(`${MB(pendingBytes)} MB`);
      if (s.assetsError) parts.push(s.assetsError);
      setPill(assetsRow.pill, s.assetsReady ? t.ready : t.absent, s.assetsReady ? 'on' : 'off');
      assetsRow.detail.textContent = parts.join(' · ');
      downloadBtn.disabled = s.assetsWorking;
      // 训练 WebUI
      if (s.running && !s.starting) setPill(serverRow.pill, t.running, 'on');
      else if (s.starting) setPill(serverRow.pill, t.starting, 'warn');
      else setPill(serverRow.pill, t.stopped, 'off');
      serverRow.detail.textContent = s.url ?? '';
      startBtn.hidden = stopFirst.el.hidden = s.running || s.starting;
      stopBtn.hidden = !(s.running || s.starting);
      openBtn.disabled = !s.url;
      startErrorNote.hidden = startErrorActs.hidden = !s.startError;
      startErrorNote.textContent = s.startError ?? '';
      fixDepsBtn.disabled = s.deps === 'installing';
      // 日志：展开时才把尾部刷进去
      if (expanded) log.textContent = s.logTail.join('\n');
    }

    const refresh = async () => {
      try { render(await ctx.invoke<TrainerState>('trainerState')); } catch (err) { if (!state) msg.textContent = errText(err); }
    };
    void refresh();
    ctx.interval(() => void refresh(), 2000);

    ctx.root.append(status, msg);
  },
};

type ConfigField = {
  key: string;
  type: string;
  title: string;
  description?: string;
  options?: Array<{ value: string; label: string }>;
  path?: { kind?: 'file' | 'directory'; extensions?: string[] };
  minimum?: number;
  maximum?: number;
  multipleOf?: number;
  xHot: boolean;
};
type ConfigResp = { groupId: string; title?: string; description?: string; properties: ConfigField[]; values: Record<string, unknown> };
type HttpApiState = {
  enabled: boolean;
  port: number;
  listening: boolean;
  listeningPort: number | null;
  issue: { kind: 'port' | 'failed'; port: number; detail: string } | null;
  selfConflict: boolean;
};
type QqGuide = {
  installed: boolean;
  httpApi: boolean;
  port: number;
  voice: string;
  emotion: string;
  emotionExtra: string;
  tokenSet: boolean;
  path: string;
  values: Array<{ label: string; value: string }>;
  current: { enabled: boolean; provider: string; tts: boolean; voiceBaseUrl: string; voiceVoice: string } | null;
};

/** 「与其他插件联动」页底部的 QQ 对接说明：展示要填的值 + 一键写入。 */
async function mountQqGuide(ctx: WebUiPanelContext, host: HTMLElement, onChanged?: () => void): Promise<void> {
  const { ui } = ctx;
  const t = panelText(ctx.language);
  const sec = ui.section(t.qqTitle, t.qqHint);
  const status = ui.h('div', 'gsv-detail');
  const steps = ui.h('div', 'gsv-cfg');
  steps.append(
    ui.h('div', 'gsv-detail', `1. ${t.qqStep1}`),
    ui.h('div', 'gsv-detail', `2. ${t.qqStep2}`),
    ui.h('div', 'gsv-detail', `3. ${t.qqStep3}`),
  );
  const code = ui.h('pre', 'gsv-output');
  const extra = ui.h('div', 'gsv-detail');
  const acts = ui.actions();
  const msg = ui.msgline();
  let guide: QqGuide | null = null;
  const codeText = () => (guide ? guide.values.map((v) => `${v.label} = ${v.value}`).join('\n') : '');
  const copyAll = ui.copyButton(() => codeText(), { label: t.qqCopyAll, size: 'sm' });
  const copyExtra = ui.copyButton(() => guide?.emotionExtra ?? '', { label: t.qqCopyExtra, size: 'sm' });
  const write = ui.button(t.qqWrite, {
    variant: 'primary',
    size: 'sm',
    onClick: () => {
      void (async () => {
        if (!(await ui.confirm({ title: t.qqWrite, body: t.qqConfirm }))) return;
        msg.classList.remove('bad');
        msg.textContent = '';
        try {
          const res = await ctx.invoke<{ ok: boolean; path: string; backup: string }>('writeQqVoice');
          ui.toast(t.qqWriteOk);
          msg.textContent = `${t.qqWriteOk}（${res.path}）`;
          await load();
          onChanged?.();
        } catch (err) {
          msg.textContent = errText(err);
          msg.classList.add('bad');
        }
      })();
    },
  });
  acts.append(write, copyAll, copyExtra);
  sec.append(status, steps, code, extra, acts, msg);
  host.append(sec);

  const load = async () => {
    try {
      guide = await ctx.invoke<QqGuide>('qqGuide');
      status.textContent = [
        guide.installed ? t.qqInstalled : t.qqMissing,
        guide.httpApi ? t.qqApiOn : t.qqApiOff,
        guide.tokenSet ? t.qqTokenWarn : '',
        guide.current ? `${t.qqCurrent}：${guide.current.provider || '—'} · ${guide.current.voiceBaseUrl || '—'} · ${guide.current.voiceVoice || '—'}` : '',
      ].filter(Boolean).join(' · ');
      code.textContent = guide.values.map((v) => `${v.label}：${v.value}`).join('\n');
      extra.textContent = guide.emotionExtra ? `${t.qqEmotionExtra}${guide.emotionExtra}` : t.qqEmotionHint;
      copyExtra.disabled = !guide.emotionExtra;
      write.disabled = !guide.installed;
    } catch (err) {
      status.textContent = errText(err);
    }
  };
  await load();
}

/**
 * 「出口变声（RVC）」子卡：检测 / 端点 / 超时 / 变调 / 索引率 / 一键写入 / 试听。
 * 检测只读对方 `/health`；一键写入把卡片上的值一次写进 `worlds.gpt-sovits.rvc`；
 * 试听走 `rvcTest`：整条「合成 → RVC → WAV」都真跑，但只在浏览器里播放。
 */
async function mountRvcCard(ctx: WebUiPanelContext, host: HTMLElement, values: Record<string, unknown>, onWrite?: (next: { enabled: boolean; endpoint: string }) => void): Promise<void> {
  const { ui } = ctx;
  const t = panelText(ctx.language);
  const msg = ui.msgline();
  const status = ui.h('div', 'gsv-detail');
  const read = (key: string, fallback: string): string => {
    const v = values[`worlds.gpt-sovits.rvc.${key}`];
    return v == null || v === '' ? fallback : String(v);
  };
  const enabledKey = Object.keys(values).find((k) => k.endsWith('.rvc.enabled')) ?? 'worlds.gpt-sovits.rvc.enabled';
  let savedEndpoint = read('endpoint', 'http://127.0.0.1:9881');
  const enabled = ui.checkbox(t.rvcEnabled, {
    checked: values[enabledKey] === true,
    onChange: (checked: boolean) => void saveEnabled(checked),
  });
  const endpoint = ui.input({ value: read('endpoint', 'http://127.0.0.1:9881') });
  const timeout = ui.input({ type: 'number', value: read('timeoutMs', '8000') });
  timeout.min = '500';
  timeout.max = '60000';
  timeout.step = '100';
  const pitch = ui.input({ type: 'number', value: read('pitch', '0') });
  pitch.min = '-24';
  pitch.max = '24';
  pitch.step = '1';
  const indexRate = ui.input({ type: 'number', value: read('indexRate', '0.3') });
  indexRate.min = '0';
  indexRate.max = '1';
  indexRate.step = '0.05';

  const knobs = ui.h('div', 'gsv-cfg');
  knobs.style.display = 'grid';
  knobs.style.gridTemplateColumns = 'repeat(3, minmax(7em, 1fr))';
  knobs.style.gap = '.6em';
  knobs.append(ui.field(t.rvcTimeout, timeout), ui.field(t.rvcPitch, pitch), ui.field(t.rvcIndexRate, indexRate));
  const endpointField = ui.h('div', 'gsv-cfg');
  endpointField.append(ui.field(t.rvcEndpoint, endpoint));

  const audio = ui.h('audio');
  audio.controls = true;
  audio.hidden = true;
  let url: string | null = null;
  ctx.own({ dispose: () => { if (url) URL.revokeObjectURL(url); } });

  const probeBtn = ui.button(t.rvcProbe, { size: 'sm', onClick: () => void probe() });
  const writeBtn = ui.button(t.rvcWrite, { variant: 'primary', size: 'sm', onClick: () => void write() });
  const testBtn = ui.button(t.rvcTest, { size: 'sm', onClick: () => void test() });
  const acts = ui.actions();
  acts.append(probeBtn, writeBtn, testBtn);

  host.append(ui.h('div', 'gsv-detail', t.rvcTestHint), enabled.el, endpointField, knobs, ui.h('div', 'gsv-detail', t.rvcWriteHint), acts, status, audio, msg);

  /** 启用/停用即时写盘，不等「保存参数」；保存失败就把勾选还原。 */
  async function saveEnabled(checked: boolean): Promise<void> {
    msg.textContent = '';
    msg.classList.remove('bad');
    try {
      await ctx.invoke('setConfigValue', [enabledKey, checked]);
      values[enabledKey] = checked;
      ui.toast(t.saved);
      onWrite?.({ enabled: checked, endpoint: savedEndpoint });
    } catch (err) {
      enabled.input.checked = !checked;
      msg.textContent = errText(err);
      msg.classList.add('bad');
    }
  }

  async function probe(): Promise<void> {
    probeBtn.disabled = true;
    try {
      const r = await ctx.invoke<RvcProbe>('rvcProbe');
      status.textContent = r.state === 'ready' ? t.rvcProbeReady(r.device ?? '', r.model ?? '')
        : r.state === 'not-ready' ? t.rvcProbeNotReady
          : r.state === 'absent' ? t.rvcProbeAbsent
            : r.state === 'off' ? t.rvcProbeOff
              : t.rvcProbeError(r.detail);
    } catch (err) {
      status.textContent = errText(err);
    } finally {
      probeBtn.disabled = false;
    }
  }

  async function write(): Promise<void> {
    msg.textContent = '';
    msg.classList.remove('bad');
    try {
      await ctx.invoke('rvcWrite', [{
        endpoint: endpoint.value.trim(),
        timeoutMs: Number(timeout.value),
        pitch: Number(pitch.value),
        indexRate: Number(indexRate.value),
      }]);
      savedEndpoint = endpoint.value.trim();
      ui.toast(t.rvcWriteOk);
      onWrite?.({ enabled: values[enabledKey] === true, endpoint: savedEndpoint });
      await probe();
    } catch (err) {
      msg.textContent = errText(err);
      msg.classList.add('bad');
    }
  }

  async function test(): Promise<void> {
    msg.textContent = '';
    msg.classList.remove('bad');
    const busy = ui.busy(t.rvcTest, t.rvcTestBusy);
    testBtn.disabled = true;
    try {
      const blob = await ctx.invokeBinary('rvcTest', []);
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(blob);
      audio.src = url;
      audio.hidden = false;
      void audio.play().catch(() => undefined);
    } catch (err) {
      msg.textContent = errText(err);
      msg.classList.add('bad');
    } finally {
      busy.dispose();
      testBtn.disabled = false;
    }
  }

  await probe();
}

/**
 * 渲染一个配置字段；保存走面板的 `setConfigValue`，和原配置页是同一份值。
 */
function mountConfigField(ctx: WebUiPanelContext, host: HTMLElement, f: ConfigField, value: unknown, afterSave?: (next: unknown) => void): HTMLElement {
  const { ui } = ctx;
  const t = panelText(ctx.language);
  let pending: { dispose(): void } | null = null;
  const save = (next: unknown) => {
    void ctx.invoke('setConfigValue', [f.key, next]).then(
      () => { ui.toast(t.saved); afterSave?.(next); },
      (err: unknown) => ui.toast(`${t.saveFailed}: ${errText(err)}`, 'bad'),
    );
  };
  const commit = (next: unknown, immediate = false) => {
    pending?.dispose();
    pending = null;
    if (immediate) save(next);
    else pending = ctx.timeout(() => { pending = null; save(next); }, 350);
  };

  let control: HTMLElement;
  if (f.type === 'boolean') {
    control = ui.checkbox('', { checked: !!value, onChange: (v: boolean) => commit(v, true) }).el;
  } else if (f.options?.length) {
    const current = f.options.some((o) => o.value === String(value ?? '')) ? String(value ?? '') : f.options[0].value;
    control = ui.select({ value: current, options: f.options, onChange: (v: string) => commit(v, true) });
  } else if (f.path) {
    const input = ui.input({ value: value == null ? '' : String(value), onChange: (v: string) => commit(v) });
    const pick = ui.button(f.path.kind === 'directory' ? t.chooseDir : t.chooseFile, {
      size: 'sm',
      onClick: () => {
        void ctx.pickPath({
          kind: f.path?.kind === 'directory' ? 'directory' : 'file',
          extensions: f.path?.extensions,
          currentPath: input.value,
        }).then((chosen) => {
          if (!chosen) return;
          input.value = chosen;
          commit(chosen, true);
        });
      },
    });
    const row = ui.h('div', 'gsv-acts');
    input.style.flex = '1';
    row.append(input, pick);
    control = row;
  } else if (f.type === 'number' || f.type === 'integer') {
    const input = ui.input({ type: 'number', value: value == null ? '' : String(value), onChange: (v: string) => commit(Number(v)) });
    if (f.minimum !== undefined) input.min = String(f.minimum);
    if (f.maximum !== undefined) input.max = String(f.maximum);
    if (f.multipleOf !== undefined) input.step = String(f.multipleOf);
    control = input;
  } else if (f.key.endsWith('.voice.text')) {
    control = ui.textarea({ value: value == null ? '' : String(value), rows: 2, onChange: (v: string) => commit(v) });
  } else {
    control = ui.input({ value: value == null ? '' : String(value), onChange: (v: string) => commit(v) });
  }

  const wrap = ui.h('div', 'gsv-cfg');
  wrap.append(ui.field(f.title + (f.xHot ? '' : t.restartNeeded), control));
  if (f.description) wrap.append(ui.h('div', 'gsv-detail', f.description));
  host.append(wrap);
  return control;
}

/**
 * 配置分类页：一个面板 = 一组配置（音色与台词 / 输出与保存 / 推理服务）。
 * 字段标题与说明来自配置组 schema，保存走 `setConfigValue`，和旧配置页是同一份值。
 */
function configPanel(group: string): WebUiPanel {
  return {
    async mount(ctx: WebUiPanelContext) {
      const { ui } = ctx;
      const t = panelText(ctx.language);
      let resp: ConfigResp;
      try {
        resp = await ctx.invoke<ConfigResp>('config', [group, '', false]);
      } catch (err) {
        ctx.root.append(ui.msgline(errText(err), true));
        return;
      }
      if (!resp || !Array.isArray(resp.properties)) {
        ctx.root.append(ui.msgline(errText((resp as unknown as { error?: string })?.error ?? 'config unavailable'), true));
        return;
      }
      const sheet = ui.sheet({ title: resp.title || group, desc: resp.description });
      ctx.root.append(sheet.el);
      if (!resp.properties.length) {
        sheet.body.append(ui.placeholder(t.noFields));
        return;
      }
      // 「推理服务」只展示「语音」页当前所选引擎对应的设置项，别把三套引擎的字段全堆出来。
      if (group === 'world:gpt-sovits:service') {
        let engine = 'local';
        try {
          const main = await ctx.invoke<ConfigResp>('config', ['world:gpt-sovits', '', false]);
          const key = Object.keys(main.values).find((k) => k.endsWith('.ttsEngine'));
          if (key) engine = String(main.values[key] ?? '');
        } catch { /* 读不到主配置时按本地处理，至少不把字段全藏掉 */ }
        const backendKey = resp.properties.find((f) => f.key.endsWith('.localBackend'))?.key;
        const rawBackend = backendKey ? String(resp.values[backendKey] ?? 'torch') : 'torch';
        const backend = rawBackend === 'gsv-cpp' ? 'gsv-cpp' : rawBackend === 'softvoice' ? 'softvoice' : 'torch';
        const allowedFor = (): Set<string> | null => {
          if (engine !== 'local') return new Set();
          if (backend === 'gsv-cpp') return new Set(['gsvCppDir', 'gsvCppUrl', 'gsvCppDevice', 'autoStart', 'idleMinutes', 'lowMemorySleepMiB']);
          if (backend === 'softvoice') return new Set([
            'softvoiceDir', 'softvoiceDevice', 'softvoiceRefPadFrames', 'softvoiceFlashAttention', 'softvoiceCache',
            'softvoiceGateMode', 'softvoiceHeadTrimMs', 'autoStart', 'idleMinutes', 'lowMemorySleepMiB',
          ]);
          return new Set(['tier', 'torchDevice', 'maxVramGb', 'voiceModel', 'autoStart', 'idleMinutes', 'lowMemorySleepMiB', 'serverUrl', 'runtimeDir']);
        };
        const allowed = allowedFor();
        const properties = resp.properties.filter((f) => {
          const name = f.key.split('.').pop() ?? f.key;
          if (name === 'localBackend') return false;
          return allowed?.has(name) === true;
        });
        if (!properties.length) {
          sheet.body.append(ui.h('div', 'gsv-detail', engine === 'cloud' ? t.serviceFieldsCloud : t.serviceFieldsNoLocal));
          return;
        }
        sheet.body.append(ui.h('div', 'gsv-detail', t.serviceFilterNote));
        for (const f of properties) mountConfigField(ctx, sheet.body, f, resp.values[f.key]);
        return;
      }
      for (const f of resp.properties) mountConfigField(ctx, sheet.body, f, resp.values[f.key]);
    },
  };
}

type LinkCard = { el: HTMLElement; body: HTMLElement; note: HTMLElement };

/**
 * 「与其他插件联动」：按插件拆成可折叠卡片（中文大标题 + 英文小标题），折叠时右侧一行摘要。
 * 折叠状态与展开/收起交给宿主的 `ui.foldSheet`（存面板 memo，与听搭子设置页同一套原语）；
 * 老宿主没有这个原语时退回普通卡，不白屏。摘要在每次保存成功后重算，不整页重绘。
 */
function linkPanel(): WebUiPanel {
  return {
    async mount(ctx: WebUiPanelContext) {
      const { ui } = ctx;
      const t = panelText(ctx.language);
      let resp: ConfigResp;
      try {
        resp = await ctx.invoke<ConfigResp>('config', ['world:gpt-sovits:link', '', false]);
      } catch (err) {
        ctx.root.append(ui.msgline(errText(err), true));
        return;
      }
      if (!resp || !Array.isArray(resp.properties)) {
        ctx.root.append(ui.msgline(errText((resp as unknown as { error?: string })?.error ?? 'config unavailable'), true));
        return;
      }

      const values: Record<string, unknown> = { ...resp.values };
      const value = (suffix: string): unknown => {
        const key = resp.properties.find((f) => f.key.endsWith(suffix))?.key;
        return key === undefined ? undefined : values[key];
      };
      const text = (suffix: string, fallback = ''): string => {
        const v = value(suffix);
        return v == null || v === '' ? fallback : String(v);
      };

      const foldSheet = (ui as unknown as {
        foldSheet?: (id: string, opts: { title: string; en?: string; desc?: string; defaultOpen?: boolean }) => LinkCard;
      }).foldSheet;
      const card = (id: string, title: string, en: string, desc: string): LinkCard => {
        if (typeof foldSheet === 'function') {
          const s = foldSheet.call(ui, id, { title, en, desc, defaultOpen: false });
          return { el: s.el, body: s.body, note: s.note };
        }
        const s = ui.sheet({ title, en, desc });
        return { el: s.el, body: s.body, note: s.note };
      };

      const notes: Array<() => void> = [];
      const refresh = (): void => { for (const draw of notes) draw(); };
      const mount = (host: HTMLElement, suffix: string): HTMLElement | null => {
        const f = resp.properties.find((item) => item.key.endsWith(suffix));
        if (!f) return null;
        return mountConfigField(ctx, host, f, values[f.key], (next) => {
          values[f.key] = next;
          refresh();
        });
      };
      // 一键写入会绕过上面的逐字段保存：重新拉一次配置再刷新摘要。
      const reload = async (): Promise<void> => {
        try {
          const next = await ctx.invoke<ConfigResp>('config', ['world:gpt-sovits:link', '', false]);
          if (next && Array.isArray(next.properties)) for (const [k, v] of Object.entries(next.values)) values[k] = v;
        } catch {
          // 拉不到就保留旧值，摘要不闪。
        }
        refresh();
      };

      // 本机语音接口（通用）：任何插件都能来取，不是 QQ 专用；放在联动页最上面。
      const api = card('link-api', t.localApiTitle, 'local http tts', t.localApiDesc);
      const apiQueue = ui.h('div', 'gsv-detail', t.apiQueueHint);
      const apiState = ui.msgline();
      const apiHowTo = ui.h('div', 'gsv-detail');
      const apiSwitch = mount(api.body, '.httpApi');
      const apiPort = mount(api.body, '.httpPort');
      const apiToken = mount(api.body, '.httpToken');
      if (apiSwitch) (apiSwitch as HTMLInputElement).setAttribute('aria-label', t.localApiTitle);
      // 开关关着时端口与令牌不生效：置灰，别让人以为填了就在用。
      const syncApi = (): void => {
        const on = value('.httpApi') === true;
        for (const el of [apiPort, apiToken]) if (el) (el as HTMLInputElement).disabled = !on;
        apiQueue.textContent = on ? t.apiQueueHint : t.apiOffHint;
      };
      notes.push(() => {
        api.note.textContent = `${t.sumApi(value('.httpApi') === true, text('.httpPort', '9880'))} · ${t.sumToken(text('.httpToken') !== '')}`;
        syncApi();
        apiHowTo.textContent = t.apiHowTo(text('.httpPort', '9880'));
      });
      api.body.append(apiQueue, apiState, apiHowTo);
      ctx.root.append(api.el);

      const drawApi = (s: HttpApiState): void => {
        apiState.classList.remove('bad');
        if (!s.enabled) { apiState.textContent = t.apiOffState; return; }
        if (s.listening) { apiState.textContent = t.apiListening(s.listeningPort ?? s.port); return; }
        if (s.issue?.kind === 'port') {
          apiState.textContent = s.selfConflict ? t.apiPortSelf(s.port) : t.apiPortTaken(s.port);
          apiState.classList.add('bad');
        } else if (s.issue) {
          apiState.textContent = t.apiStartFailed(s.issue.detail);
          apiState.classList.add('bad');
        } else {
          apiState.textContent = t.apiStarting;
        }
      };
      const refreshApi = async (): Promise<void> => {
        try { drawApi(await ctx.invoke<HttpApiState>('httpApiState')); } catch { /* 其它卡片不受影响 */ }
      };
      void refreshApi();
      ctx.interval(() => void refreshApi(), 2000);

      // 新版 QQ 插件（cortico-world-qq-final / NapCat）：渠道语音规则 + 对接指南。
      const fresh = card('link-qq-final', t.newQqTitle, 'cortico-world-qq-final', t.newQqDesc);
      notes.push(() => { fresh.note.textContent = value('.channelVoice') === true ? t.sumOn : t.sumOff; });
      ctx.root.append(fresh.el);
      mount(fresh.body, '.channelVoice');
      await mountQqGuide(ctx, fresh.body, () => void reload());

      // QQ Bot 插件（cortico-world-qqbot）：音频句柄 + FFmpeg。
      const bot = card('link-qqbot', t.qqbotTitle, 'cortico-world-qqbot', t.qqbotDesc);
      notes.push(() => { bot.note.textContent = value('.qqbotVoice') === true ? t.sumOn : t.sumOff; });
      ctx.root.append(bot.el);
      mount(bot.body, '.qqbotVoice');

      // 旧版 QQ 插件（cortico-world-qq）：附件句柄。
      const legacy = card('link-old-qq', t.oldQqTitle, 'cortico-world-qq', t.oldQqDesc);
      notes.push(() => { legacy.note.textContent = value('.shareAudio') === true ? t.sumOn : t.sumOff; });
      ctx.root.append(legacy.el);
      mount(legacy.body, '.shareAudio');

      // DiffSinger 唱歌：地址。
      const sing = card('link-sing', t.singTitle, 'cortico-world-singer-for-coopanion', t.singDesc);
      notes.push(() => { sing.note.textContent = t.sumValue(text('.singUrl')); });
      ctx.root.append(sing.el);
      mount(sing.body, '.singUrl');

      // RVC 出口变声：卡内自己写配置，写入成功后按它回传的值刷新摘要。
      const rvcState = { enabled: value('.rvc.enabled') === true, endpoint: text('.rvc.endpoint') };
      const rvc = card('link-rvc', t.rvcTitle, 'cortico-world-rvc-for-coopanion', t.rvcDesc);
      notes.push(() => {
        rvc.note.textContent = rvcState.enabled ? `${t.sumOn} · ${rvcState.endpoint}` : t.sumOff;
      });
      ctx.root.append(rvc.el);
      await mountRvcCard(ctx, rvc.body, values, (next) => {
        Object.assign(rvcState, next);
        refresh();
      });

      refresh();
    },
  };
}

const bundle: WebUiClientBundle = {
  panels: {
    voice: voicePanel,
    voices: voicesPanel,
    'cfg-voice': configPanel('world:gpt-sovits'),
    'cfg-output': configPanel('world:gpt-sovits:output'),
    'cfg-link': linkPanel(),
    'cfg-service': configPanel('world:gpt-sovits:service'),
    train: trainPanel,
  },
};
export default bundle;
