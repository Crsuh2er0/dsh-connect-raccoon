/**
 * 浏览器半侧：小浣熊设置页与输入框左侧的积分胶囊。
 *
 * 职责：经宿主的两条路由读状态、发白名单动作，把账号池、模型目录、登录相位与
 * 桌面端探测结果画出来；本文件不直接访问 xiaohuanxiong.com，也不接触任何令牌。
 * 依赖：`ctx.slots`（回调晚执行）、`ctx.locale`（文案注册与绑定）、宿主提供的 `react`。
 * 不变量：只请求 STATUS_PATH 与 ACTION_PATH；轮询与登录探测都可取消；字段名以
 * `docs/CONTRACT.md` 为准，写错不会报错只会静默显示空白。
 */

(function bootstrapRaccoonClient() {
  var BUNDLE_NAME = 'dsh-connect-raccoon';
  var PROVIDER_ID = 'raccoon';
  var STATUS_PATH = '/plugins/dsh-connect-raccoon/status';
  var ACTION_PATH = '/plugins/dsh-connect-raccoon/action';
  /** 设置页与图标的公共 id：两者必须相等，宿主才会把图标放进这一节。 */
  var SECTION_ID = BUNDLE_NAME;
  /** 状态轮询间隔；诊断页可以就地关掉。 */
  var POLL_INTERVAL_MS = 60000;
  /** 登录会话进行中的探测间隔（契约 §四 规定 1000ms）。 */
  var LOGIN_POLL_MS = 1000;
  /**
   * 设置写回的超时。
   *
   * 写回走一条串行队列：一次永不返回的请求会永久卡住后续所有勾选，
   * 而且 `busy` 会一直为 true、复选框全灰。超时后用 AbortSignal 中止，
   * 让队列继续，并把失败如实提示出来。
   */
  var SETTINGS_WRITE_TIMEOUT_MS = 15000;
  /** 本文件认识的契约版本；更大的 schemaVersion 只提示、不白屏。 */
  var KNOWN_SCHEMA_VERSION = 1;
  /** 阿里云验证码 2.0：与桌面端 1.3.0 相同的 SDK、场景与前缀（后缀在配置里）。 */
  var CAPTCHA_SDK_URL = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
  var CAPTCHA_SCENE_ID = '1pkmy0x3';
  var CAPTCHA_PREFIX = 'hk1r5l';

  var CSS = [
    '.dsr-root{display:flex;flex-direction:column;gap:14px;min-width:0;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary)}',
    '.dsr-head{display:flex;flex-direction:column;gap:6px;min-width:0}',
    '.dsr-heading{display:flex;align-items:center;flex-wrap:wrap;gap:9px;min-width:0}',
    '.dsr-title{margin:0;font-size:17px;font-weight:600;line-height:1.4}',
    '.dsr-version{font-size:12px;color:var(--dsw-alias-label-tertiary)}',
    '.dsr-desc{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}',
    '.dsr-tabs{display:flex;gap:2px;overflow-x:auto;border-bottom:1px solid var(--dsw-alias-border-l1)}',
    '.dsr-tab{appearance:none;font:inherit;cursor:pointer;flex:none;border:0;border-bottom:2px solid transparent;background:transparent;padding:7px 13px;white-space:nowrap;color:var(--dsw-alias-label-tertiary)}',
    '.dsr-tab[data-active="true"]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary)}',
    '.dsr-tab:focus-visible,.dsr-btn:focus-visible,.dsr-pill-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
    '.dsr-panel{display:flex;flex-direction:column;gap:10px;min-width:0}',
    '.dsr-panel[hidden]{display:none}',
    '.dsr-card{min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);padding:12px 14px;display:flex;flex-direction:column;gap:8px}',
    '.dsr-card-title{margin:0;font-size:13px;font-weight:600;line-height:1.4}',
    '.dsr-hint{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}',
    '.dsr-warn{margin:0;font-size:12px;line-height:1.6;border-left:3px solid var(--dsw-alias-brand-primary);padding:6px 10px;background:var(--dsw-alias-bg-layer-3);border-radius:0 6px 6px 0;color:var(--dsw-alias-label-secondary)}',
    '.dsr-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}',
    '.dsr-btn{appearance:none;font:inherit;font-size:12px;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);padding:4px 10px;white-space:nowrap}',
    '.dsr-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-3)}',
    '.dsr-btn:disabled{opacity:.5;cursor:not-allowed}',
    '.dsr-btn[data-tone="danger"]{color:var(--dsw-alias-label-secondary)}',
    '.dsr-btn[data-tone="primary"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}',
    '.dsr-table{width:100%;border-collapse:collapse;font-size:12px}',
    '.dsr-table th{text-align:left;font-weight:600;font-size:11px;color:var(--dsw-alias-label-tertiary);padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);white-space:nowrap}',
    '.dsr-table td{padding:7px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);vertical-align:middle}',
    '.dsr-table tr[data-current="true"] td{background:var(--dsw-alias-bg-layer-3)}',
    '.dsr-table tr:last-child td{border-bottom:0}',
    '.dsr-scroll{overflow-x:auto;min-width:0;border-radius:8px}',
    '.dsr-cell-main{display:flex;flex-direction:column;gap:1px;min-width:0}',
    '.dsr-name{font-weight:600;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
    '.dsr-sub{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}',
    '.dsr-badge{display:inline-block;font-size:10px;line-height:16px;padding:0 5px;border-radius:4px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);margin-left:4px;white-space:nowrap}',
    '.dsr-bad{color:var(--dsw-alias-label-secondary);font-weight:600}',
    '.dsr-muted{color:var(--dsw-alias-label-tertiary)}',
    '.dsr-kv{display:grid;grid-template-columns:minmax(120px,auto) 1fr;gap:4px 12px;font-size:12px;min-width:0}',
    '.dsr-k{color:var(--dsw-alias-label-tertiary)}',
    '.dsr-v{color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;min-width:0}',
    '.dsr-textarea{width:100%;box-sizing:border-box;min-height:74px;font:inherit;font-size:12px;line-height:1.5;padding:7px 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);resize:vertical}',
    '.dsr-input{box-sizing:border-box;font:inherit;font-size:12px;padding:5px 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
    '.dsr-qr{display:inline-flex;padding:10px;border-radius:8px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2)}',
    '.dsr-qr svg{display:block;width:196px;height:196px}',
    '.dsr-field{display:flex;flex-direction:column;gap:4px;min-width:0}',
    '.dsr-field-label{font-size:12px;color:var(--dsw-alias-label-secondary)}',
    '.dsr-check{display:inline-flex;align-items:center;gap:5px;cursor:pointer;font-size:12px}',
    '.dsr-check input{cursor:pointer;margin:0}',
    '.dsr-effort{display:flex;flex-wrap:wrap;gap:2px 9px;min-width:150px}',
    '.dsr-link{color:var(--dsw-alias-brand-primary);text-decoration:none;border-bottom:1px solid var(--dsw-alias-brand-primary);cursor:pointer}',
    '.dsr-phase{display:flex;align-items:center;gap:8px;min-width:0}',
    '.dsr-spinner{width:12px;height:12px;flex:none;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);animation:dsr-spin .9s linear infinite}',
    '@keyframes dsr-spin{to{transform:rotate(360deg)}}',
    '.dsr-pill{position:relative;display:inline-flex;align-items:center}',
    '.dsr-pill-btn{appearance:none;font:inherit;font-size:12px;line-height:1.4;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);padding:1px 9px;white-space:nowrap}',
    '.dsr-pill-btn:hover{background:var(--dsw-alias-bg-layer-3)}',
    '.dsr-pop{position:absolute;bottom:calc(100% + 6px);left:0;z-index:10;min-width:250px;max-width:330px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);padding:8px 10px;font-size:12px;line-height:1.6;text-align:left}',
    '.dsr-pop-head{font-weight:600;margin-bottom:4px;display:flex;align-items:center;justify-content:space-between;gap:8px}',
    '.dsr-pop-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:4px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}',
    '.dsr-pop-row:last-child{border-bottom:0}',
    '.dsr-pop-name{min-width:0;overflow-wrap:anywhere;display:flex;flex-direction:column;gap:1px}',
    '.dsr-pop-value{white-space:nowrap;color:var(--dsw-alias-label-secondary)}',
    '.dsr-empty{padding:14px 0;text-align:center;font-size:12px;color:var(--dsw-alias-label-tertiary)}',
    '.dsr-modal-backdrop{position:fixed;inset:0;z-index:100;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45);padding:16px}',
    '.dsr-modal{width:min(440px,100%);box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);padding:16px;display:flex;flex-direction:column;gap:10px;box-shadow:0 12px 40px rgba(0,0,0,.35)}',
    '.dsr-modal-title{margin:0;font-size:14px;font-weight:600;line-height:1.4}',
    '.dsr-modal-actions{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end}',
    '.dsr-modal-msg{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
    '.dsr-report-row{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px;padding:4px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12px}',
    '.dsr-report-row:last-child{border-bottom:0}',
    '.dsr-report-name{font-weight:600;color:var(--dsw-alias-label-primary);min-width:0;overflow-wrap:anywhere}',
    '.dsr-report-msg{color:var(--dsw-alias-label-tertiary);flex:1 1 180px;min-width:0;overflow-wrap:anywhere}',
    '.dsr-toast-stack{position:fixed;top:16px;right:16px;z-index:1100;display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:min(380px,calc(100vw - 32px));pointer-events:none}',
    '.dsr-toast{display:flex;align-items:flex-start;gap:8px;width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-shadow:0 8px 28px rgba(0,0,0,.3);font-size:12px;line-height:1.6;pointer-events:auto}',
    '.dsr-toast[data-tone="bad"]{border-color:var(--dsw-alias-brand-primary)}',
    '.dsr-toast-text{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}',
    // 自动补领时的验证码弹窗定位：**不能挪到屏幕外**。
    //
    // 2026-12-19 实测（同一台机器、同一个 headed Chrome、同一份 SDK）：
    //   有界面 + 默认位置        → claim 成功，到账 300
    //   有界面 + left:-10000px   → 1000201 captcha_invalid
    //   headless                 → 1000201 captcha_invalid
    // 阿里云验证码会校验「弹窗是否真的呈现在可见视口内」，把元素移出视口与无头浏览器
    // 等价，一律判为不可信 —— 这正是「自动签到开了却从来不生效」的根因。
    //
    // 现在的做法：弹窗留在视口内的正常位置，只降低不透明度让它不喧宾夺主；
    // 需要滑块时用户仍然看得见、点得到。补领最终失败时直接打开可见弹层
    // （见 AutoClaimRunner 的 onClose → openManual）。
    //
    // 注意：opacity 这一档**没有真机验证过**。已验证的只有「默认位置成功 /
    // left:-10000px 失败 / headless 失败」。若阿里云把低不透明度也判为不可见，
    // 自动尝试会稳定失败并立刻转可见弹层 —— 功能仍可用，只是多花一次尝试预算。
    'html.dsr-captcha-invisible #aliyunCaptcha-window-popup,html.dsr-captcha-invisible #aliyunCaptcha-window-float,html.dsr-captcha-invisible #aliyunCaptcha-mask,html.dsr-captcha-invisible #aliyunCaptcha-float-wrapper{opacity:.35 !important;transition:opacity .2s ease}',
  ].join('\n');

  var zh = {
    navLabel: '小浣熊',
    title: '商汤小浣熊',
    subtitle: '有桌面端时自动复用本机登录态；没有桌面端时用网页授权或微信扫码登录。多账号可勾选进池、手动切换、失败自动换号。',
    tabAccounts: '账号池',
    tabModels: '模型',
    tabLogin: '登录',
    tabDiag: '诊断',

    refresh: '刷新',
    copy: '复制',
    copied: '已复制',
    cancel: '取消',
    confirm: '确定',
    dismiss: '知道了',
    remove: '删除',
    dash: '—',
    yes: '是',
    no: '否',
    statusUnavailable: '读不到状态：宿主未就绪或这次请求失败了。界面会在下一次轮询时自动重试。',
    olderSchema: '插件比这份界面新，部分设置没有显示。',

    accountsHint: '桌面端一个登录文件只承载一个账号；要第二个账号请用网页/扫码登录。',
    accountsEmpty: '还没有任何账号。用上面的「网页登录」「扫码登录」或「从桌面端导入」加一个。',
    colAccount: '账号',
    colSource: '来源',
    colExpires: '到期',
    colCredits: '剩余积分',
    colStatus: '可用性',
    colPool: '进池',
    colCurrent: '当前选用',
    colActions: '操作',
    sourceDesktop: '桌面端',
    sourceWeb: '网页',
    sourceQr: '扫码',
    sourceImport: '导入',
    sourceUnknown: '未知',
    accountFallback: '未命名账号',
    poolOn: '账户池已启用',
    poolOff: '账户池未启用',
    poolToggle: '启用账户池（自动换号）',
    poolHint: '池内可用账号按「可用优先、快过期先花、积分高、凭据新」排序；请求失败时自动换下一个。',
    autoCheckinToggle: '每天自动签到',
    autoCheckinHint: '开启后每天（北京时间）为可签到账号领取一次积分；企业版/教育版账号会跳过。这是写操作，默认关闭。',
    poolMembers: '池成员 {count} 个',
    usable: '可用',
    unusable: '不可用',
    creditsUnknown: '读不到',
    creditsExpiring: '{amount} 将在 {date} 过期',
    testAccount: '测试',
    testAccountTitle: '发一次真实请求探测这个账号（会消耗积分）',
    deleteAccount: '删除',
    deleteAccountTitle: '只从插件里删掉这条记录，不动桌面端文件',
    confirmDelete: '确定从插件里删除「{label}」吗？桌面端文件不会被修改。',
    checkinAll: '批量签到',
    webLogin: '网页登录',
    qrLogin: '扫码登录',
    adoptDesktop: '从桌面端导入',
    exportAccounts: '导出',
    importTitle: '导入账号',
    importHint: '粘贴其它机器导出的 JSON（不含令牌）。',
    importPlaceholder: '把导出的 JSON 粘在这里',
    importSubmit: '导入',
    exportTitle: '导出结果',
    exportHint: '上面只是脱敏预览。含令牌的完整副本已写入下面这个文件，请像密码一样保管。',
    exportPathLabel: '完整导出文件路径',
    importResult: '已导入 {imported} 个，跳过 {skipped} 个',
    checkinEmpty: '没有可签到的账号（勾选进池或先添加账号）。',
    checkinSummary: '签到 {total} 个：成功 {ok} 个，失败 {failed} 个',
    checkinCaptchaSummary: '签到 {total} 个：成功 {ok} 个，需验证 {captcha} 个，未完成 {failed} 个',
    checkinClaimButton: '领取积分',
    checkinClaimTitle: '完成人机验证并领取这个账号今天的积分',
    checkinReportTitle: '签到结果',
    checkinReportEmpty: '还没有签到结果。',
    checkinVerifyTitle: '人机验证',
    checkinVerifyHint: '点「开始验证」后按提示完成阿里云验证码；没有出现滑块时通常会自动通过。验证成功后积分会自动领取，页面不要关。',
    checkinVerifyStart: '开始验证',
    checkinVerifyCancel: '取消',
    checkinVerifyLoading: '正在加载验证码…',
    checkinVerifyRunning: '正在验证…',
    checkinVerifySubmitting: '验证通过，正在领取 {points} 积分…',
    checkinVerifyFailed: '验证码加载失败：请检查网络后重试，或改用桌面客户端领取。',
    checkinVerifyUnavailable: '人机验证暂时不可用，请稍后重试。',
    checkinVerifyDenied: '验证没有通过，请重新点「领取积分」。',
    checkinVerifyPoints: '可领取 {points} 积分',
    checkinVerifyBadge: '需验证',
    checkinOutcomeClaimed: '已领取 {granted} 积分（可用 {available}）',
    checkinOutcomeAlready: '今天已经领过',
    checkinOutcomeCaptcha: '需要人机验证，点「领取积分」完成验证',
    checkinOutcomeFailed: '失败',
    checkinOutcomeUnsupported: '企业版/教育版不支持',
    checkinOutcomeCancelled: '已取消',
    autoClaimFailed: '自动领取 {name} 失败：{message}',
    autoClaimTrying: '正在自动尝试验证 {name}…',
    autoClaimAlready: '{name} 今天没有可领取的积分',
    autoClaimSucceeded: '已自动领取 {name} 的 {points} 积分',
    autoClaimTimeout: '自动验证没有通过，正在尝试打开验证窗口；若窗口没有出现，请到设置页「账号池」点该账号的「领取积分」。',
    autoClaimRetrying: '自动领取 {name} 稍后重试：{message}',
    autoClaimCancelled: '验证没有完成',
    autoClaimManualUnavailable: '打不开验证窗口：{message}。可到「账号池」点该账号的「领取积分」重试。',
    autoClaimUnsupported: '{name} 是企业版/教育版账号，不支持个人签到。',
    autoClaimCancelledNotice: '{name} 本次签到被取消（插件正在卸载），重启后会重试。',
    autoClaimManual: '手动验证',
    testRunning: '测试中…',
    effectiveLine: '实际使用：{label}',
    effectiveReason: '选择依据：{reason}',
    lastFailoverLine: '最近自动换号：{from} → {to}（{reason}）',
    lastFailoverNone: '还没有发生过自动换号',

    modelsHint: '取消勾选的模型不会出现在模型选择器里；至少要保留一个。',
    showHiddenToggle: '显示上游未公开的模型',
    showHiddenHint: '这些模型（如 Raccoon-Work 系列）上游标记为不可见，但实测能正常对话、照常扣积分，随时可能改名或下线。默认不显示。',
    modelsEmpty: '目录还是空的，点「刷新」重读一次。',
    modelsSourceLine: '目录来源：{source}',
    modelsCount: '{count} 个模型',
    modelMultiplier: '倍率 {value}',
    modelNoMultiplier: '倍率未知',
    modelPromoLabel: '促销',
    modelContext: '上下文 {k}K',
    modelVision: '识图',
    modelHidden: '未公开',
    modelReasoning: '推理',
    effortHint: '勾选要在这个模型的思考档位选择器里展示的强度；Off（关闭思考）始终可选。一个都不勾 = 不显示档位控件。',
    colMultiplier: '倍率',
    colPromo: '促销',
    colContext: '上下文',
    colEffort: '思考档位',
    modelsKeepOne: '至少要留一个模型，最后一个不能被取消勾选。',
    settingsTimeout: '设置写回超时，已中止；稍后刷新会显示宿主里的真实状态。',
    catalogError: '目录读取失败：{message}',
    modelsFetchedAt: '更新于 {time}',
    sourceLive: '实时',
    sourceSaved: '缓存',
    sourceBuiltin: '内置兜底',

    loginHintWeb: '点下面的按钮在浏览器里完成授权；授权页会把授权码自动送到本机回环地址，不用手动复制。',
    loginHintQr: '用微信扫下面的码，在小程序里确认登录。',
    loginPhaseIdle: '当前没有进行中的登录。',
    loginPhaseWaiting: '等待你在浏览器里完成登录…',
    loginPhaseExchanging: '正在换取登录凭证…',
    loginPhaseValidating: '正在校验账号…',
    loginPhaseDone: '登录成功',
    loginPhaseExpired: '登录超时，请重新发起',
    loginPhaseCancelled: '已取消',
    loginPhaseError: '登录失败',
    loginOpenAuthorize: '打开授权页',
    loginCancel: '取消登录',
    loginQrMissing: '还没拿到二维码，稍等一下或重新发起扫码登录。',
    loginExpiresAt: '这个会话在 {time} 前有效',
    loginDoneAccount: '已登录：{label}',
    loginRestartHint: '授权码是一次性的，过期后只能重新发起，不能重试同一个码。',
    loginStartWeb: '发起网页登录',
    loginStartQr: '发起扫码登录',
    loginNoSession: '没有进行中的会话。',

    diagHint: '这一页只读，用来判断读不到账号时是哪一环断了。',
    diagVersion: '插件版本',
    diagSchema: '契约版本',
    diagProvider: 'Provider',
    diagUpdated: '状态更新于',
    diagDesktop: '桌面端探测',
    diagDesktopState: '探测结果',
    diagDesktopDetected: '探测到桌面端凭据',
    diagDesktopMissing: '没探测到桌面端凭据',
    diagAuthPath: '凭据文件',
    diagConfigDir: '配置目录',
    diagExists: '文件存在',
    diagReadable: '可读',
    diagRuntime: '运行状态',
    diagNoDesktop: '本机没有可用的桌面端凭据。装客户端并登录，或改用网页登录。',
    diagReason: '原因',
    diagKeyOrder: '键序与客户端一致',
    diagMultiAccount: '一个文件多账号',
    diagAdopted: '已收进池',
    diagNickname: '昵称',
    diagExpires: '凭证到期',
    diagEffective: '下一次请求实际使用',
    diagEffectiveReason: '选择依据',
    diagCurrent: '用户手选账号',
    diagPool: '账户池',
    diagLastFailover: '最近自动换号',
    diagPolling: '后台轮询',
    diagPollingOn: '开着（60 秒一次）',
    diagPollingOff: '已关闭（界面不再自动刷新）',
    diagPollingStop: '关闭轮询',
    diagPollingResume: '恢复轮询',
    diagMultiAccountNo: '恒为否：桌面端一个文件只承载一个登录态',
    diagNoDesktop: '本机没有可用的桌面端凭据。装客户端并登录，或改用网页登录。',
    diagAccounts: '账号数',
    diagCheckin: '最近签到',

    pillName: '小浣熊',
    pillValue: '{name} · {total}',
    pillUnknown: '—',
    pillTitle: '小浣熊积分余额（点开逐账号看）',
    pillBalance: '积分余额',
    pillSwitchHint: '点一行切换当前选用。',
    pillNoAccounts: '还没有账号。',
    pillCurrent: '当前',
    pillSwitch: '切到它',
    pillExpiring: '{amount} 将在 {date} 过期',
    pillExpiresAt: '到期 {time}',

    reasonDesktopMissing: '没找到桌面端凭据文件',
    reasonDesktopUnreadable: '凭据文件读不了',
    reasonDesktopNoToken: '文件里没有可用令牌',
    reasonDesktopEncrypted: '字段是加密信封，本插件不解',
    reasonExpired: '登录已过期',
    reasonRefreshExpired: '续期令牌也过期了',
    reasonCredentialRejected: '上游拒绝了该凭据',
    reasonRateLimited: '被上游限流',
    reasonOutOfCredit: '积分耗尽',
    reasonUnknown: '未知原因',
    probeOk: '探测通过',
    probeRateLimited: '限流',
    probeOutOfCredit: '积分不足',
    probeRejected: '被拒绝',
    probeFailed: '失败',
    probeUnknown: '未探测',
    errorLine: '{code}：{message}',
    errorNoCode: '{message}',
    lastProbeAt: '探测于 {time}',
    loginKindWeb: '网页授权',
    loginKindQr: '扫码',
    exportEmpty: '没有可导出的账号。',
    importEmpty: '先粘一段 JSON 再点导入。'
  };

  var en = {
    navLabel: 'Raccoon',
    title: 'SenseTime Raccoon',
    subtitle: 'Reuses the desktop app sign-in when it exists; otherwise sign in through the browser or the WeChat mini-program QR code. Accounts can be pooled, switched by hand, and failed over automatically.',
    tabAccounts: 'Accounts',
    tabModels: 'Models',
    tabLogin: 'Sign in',
    tabDiag: 'Diagnostics',

    refresh: 'Refresh',
    copy: 'Copy',
    copied: 'Copied',
    cancel: 'Cancel',
    confirm: 'Confirm',
    dismiss: 'Dismiss',
    remove: 'Delete',
    dash: '—',
    yes: 'Yes',
    no: 'No',
    statusUnavailable: 'Status unavailable: the host is not ready or this request failed. The next poll retries automatically.',
    olderSchema: 'The plugin is newer than this UI, so some settings are not shown.',

    accountsHint: 'One desktop sign-in file carries exactly one account; use browser or QR sign-in for a second account.',
    accountsEmpty: 'No accounts yet. Add one with Browser sign-in, QR sign-in, or Import from desktop.',
    colAccount: 'Account',
    colSource: 'Source',
    colExpires: 'Expires',
    colCredits: 'Credits left',
    colStatus: 'Usable',
    colPool: 'In pool',
    colCurrent: 'Selected',
    colActions: 'Actions',
    sourceDesktop: 'Desktop',
    sourceWeb: 'Browser',
    sourceQr: 'QR',
    sourceImport: 'Imported',
    sourceUnknown: 'Unknown',
    accountFallback: 'Unnamed account',
    poolOn: 'Account pool is on',
    poolOff: 'Account pool is off',
    poolToggle: 'Enable the account pool (automatic failover)',
    poolHint: 'Pooled usable accounts are ordered by usable first, soonest expiring first, highest credits, newest credentials; a failed request moves to the next one.',
    autoCheckinToggle: 'Daily auto check-in',
    autoCheckinHint: 'Claims the daily credits once per Beijing day for checkable accounts; enterprise/education accounts are skipped. This writes to your account, so it is off by default.',
    poolMembers: '{count} pooled',
    usable: 'Usable',
    unusable: 'Unusable',
    creditsUnknown: 'unavailable',
    creditsExpiring: '{amount} expires on {date}',
    testAccount: 'Test',
    testAccountTitle: 'Send one real request to probe this account (spends credits)',
    deleteAccount: 'Delete',
    deleteAccountTitle: 'Remove only this plugin record; the desktop file is untouched',
    confirmDelete: 'Delete “{label}” from the plugin? The desktop file is not modified.',
    checkinAll: 'Check in all',
    webLogin: 'Browser sign-in',
    qrLogin: 'QR sign-in',
    adoptDesktop: 'Import from desktop',
    exportAccounts: 'Export',
    importTitle: 'Import accounts',
    importHint: 'Paste JSON exported from another machine (it never contains tokens).',
    importPlaceholder: 'Paste the exported JSON here',
    importSubmit: 'Import',
    exportTitle: 'Export result',
    exportHint: 'This is a redacted preview. The full copy (with tokens) was written to the file below — keep it like a password.',
    exportPathLabel: 'Full export file path',
    importResult: 'Imported {imported}, skipped {skipped}',
    checkinEmpty: 'No account to check in (pool some or add one first).',
    checkinSummary: 'Checked in {total}: {ok} ok, {failed} failed',
    checkinCaptchaSummary: 'Checked in {total}: {ok} ok, {captcha} need verification, {failed} unfinished',
    checkinClaimButton: 'Claim credits',
    checkinClaimTitle: 'Run the captcha and claim this account\'s credits for today',
    checkinReportTitle: 'Check-in results',
    checkinReportEmpty: 'No check-in results yet.',
    checkinVerifyTitle: 'Human verification',
    checkinVerifyHint: 'Press Start and complete the Aliyun captcha prompt. When there is no slider it usually passes automatically. Credits are claimed right after, so keep this page open.',
    checkinVerifyStart: 'Start verification',
    checkinVerifyCancel: 'Cancel',
    checkinVerifyLoading: 'Loading the captcha…',
    checkinVerifyRunning: 'Verifying…',
    checkinVerifySubmitting: 'Verified. Claiming {points} credits…',
    checkinVerifyFailed: 'The captcha failed to load. Check your network and try again, or claim in the desktop app.',
    checkinVerifyUnavailable: 'Human verification is unavailable right now. Try again later.',
    checkinVerifyDenied: 'Verification did not pass. Press Claim credits again.',
    checkinVerifyPoints: '{points} credits available',
    checkinVerifyBadge: 'Verification needed',
    checkinOutcomeClaimed: 'Claimed {granted} credits ({available} available)',
    checkinOutcomeAlready: 'Already claimed today',
    checkinOutcomeCaptcha: 'Needs human verification; press Claim credits to verify',
    checkinOutcomeFailed: 'Failed',
    checkinOutcomeUnsupported: 'Not for enterprise/education accounts',
    checkinOutcomeCancelled: 'Cancelled',
    autoClaimFailed: 'Auto-claim for {name} failed: {message}',
    autoClaimTrying: 'Trying human verification for {name}…',
    autoClaimAlready: 'No credits to claim for {name} today',
    autoClaimSucceeded: 'Auto-claimed {points} credits for {name}',
    autoClaimTimeout: 'Automatic verification did not pass. Trying to open the verification window; if it does not appear, open Settings → Accounts and press Claim credits for this account.',
    autoClaimRetrying: 'Will retry auto-claim for {name}: {message}',
    autoClaimCancelled: 'Verification was not completed',
    autoClaimManualUnavailable: 'Could not open the verification window: {message}. Open Accounts and press Claim credits for this account.',
    autoClaimUnsupported: '{name} is an enterprise/education account; personal check-in is not available.',
    autoClaimCancelledNotice: 'Check-in for {name} was cancelled (the plugin is unloading); it will retry after a restart.',
    autoClaimManual: 'Verify manually',
    testRunning: 'Testing…',
    effectiveLine: 'Actually used: {label}',
    effectiveReason: 'Chosen because: {reason}',
    lastFailoverLine: 'Last automatic failover: {from} → {to} ({reason})',
    lastFailoverNone: 'No automatic failover has happened yet',

    modelsHint: 'Unchecked models do not appear in the model picker; keep at least one.',
    showHiddenToggle: 'Show models the upstream has not published',
    showHiddenHint: 'These models (e.g. the Raccoon-Work series) are marked invisible upstream but do answer and bill normally; they may be renamed or retired at any time. Hidden by default.',
    modelsEmpty: 'The catalog is empty. Press Refresh to read it again.',
    modelsSourceLine: 'Catalog source: {source}',
    modelsCount: '{count} models',
    modelMultiplier: '×{value}',
    modelNoMultiplier: 'rate unknown',
    modelPromoLabel: 'Promo',
    modelContext: '{k}K context',
    modelVision: 'Vision',
    modelHidden: 'Unpublished',
    modelReasoning: 'Reasoning',
    effortHint: 'Check the thinking strengths to show in this model\'s effort selector; Off (thinking disabled) is always available. None checked = no effort control.',
    colMultiplier: 'Rate',
    colPromo: 'Promo',
    colContext: 'Context',
    colEffort: 'Thinking',
    modelsKeepOne: 'Keep at least one model; the last one cannot be unchecked.',
    settingsTimeout: 'Saving settings timed out and was aborted; refresh later to see the real state.',
    catalogError: 'Catalog read failed: {message}',
    modelsFetchedAt: 'Updated {time}',
    sourceLive: 'live',
    sourceSaved: 'cached',
    sourceBuiltin: 'built-in fallback',

    loginHintWeb: 'Press the button to finish authorizing in your browser; the authorize page delivers the code to a loopback address automatically, with no copying needed.',
    loginHintQr: 'Scan the code with WeChat and confirm in the mini-program.',
    loginPhaseIdle: 'No sign-in in progress.',
    loginPhaseWaiting: 'Waiting for you to finish signing in…',
    loginPhaseExchanging: 'Exchanging for credentials…',
    loginPhaseValidating: 'Validating the account…',
    loginPhaseDone: 'Signed in',
    loginPhaseExpired: 'Sign-in timed out, please start again',
    loginPhaseCancelled: 'Cancelled',
    loginPhaseError: 'Sign-in failed',
    loginOpenAuthorize: 'Open authorize page',
    loginCancel: 'Cancel sign-in',
    loginQrMissing: 'No QR code yet; wait a moment or start QR sign-in again.',
    loginExpiresAt: 'This session is valid until {time}',
    loginDoneAccount: 'Signed in: {label}',
    loginRestartHint: 'An authorization code is single-use; once expired you can only start over, not retry the same code.',
    loginStartWeb: 'Start browser sign-in',
    loginStartQr: 'Start QR sign-in',
    loginNoSession: 'No session in progress.',

    diagHint: 'This page is read-only; it shows which link broke when accounts are missing.',
    diagVersion: 'Plugin version',
    diagSchema: 'Contract version',
    diagProvider: 'Provider',
    diagUpdated: 'Status updated',
    diagDesktop: 'Desktop probe',
    diagDesktopState: 'Probe result',
    diagDesktopDetected: 'Desktop credentials detected',
    diagDesktopMissing: 'No desktop credentials detected',
    diagAuthPath: 'Credential file',
    diagConfigDir: 'Config directory',
    diagExists: 'File exists',
    diagReadable: 'Readable',
    diagRuntime: 'Runtime state',
    diagReason: 'Reason',
    diagKeyOrder: 'Key order matches the app',
    diagMultiAccount: 'Multiple accounts per file',
    diagAdopted: 'Adopted into the pool',
    diagNickname: 'Nickname',
    diagExpires: 'Credential expiry',
    diagEffective: 'Next request actually uses',
    diagEffectiveReason: 'Chosen because',
    diagCurrent: 'Selected by hand',
    diagPool: 'Account pool',
    diagLastFailover: 'Last automatic failover',
    diagPolling: 'Background polling',
    diagPollingOn: 'On (every 60 seconds)',
    diagPollingOff: 'Off (the UI no longer refreshes itself)',
    diagPollingStop: 'Stop polling',
    diagPollingResume: 'Resume polling',
    diagMultiAccountNo: 'Always no: one desktop file carries one sign-in',
    diagNoDesktop: 'No usable desktop credentials on this machine. Install and sign in to the app, or use browser sign-in.',
    diagAccounts: 'Accounts',
    diagCheckin: 'Last check-in',

    pillName: 'Raccoon',
    pillValue: '{name} · {total}',
    pillUnknown: '—',
    pillTitle: 'Raccoon credit balance (click for per-account detail)',
    pillBalance: 'Credit balance',
    pillSwitchHint: 'Click a row to select it.',
    pillNoAccounts: 'No accounts yet.',
    pillCurrent: 'Current',
    pillSwitch: 'Switch',
    pillExpiring: '{amount} expires on {date}',
    pillExpiresAt: 'Expires {time}',

    reasonDesktopMissing: 'No desktop credential file found',
    reasonDesktopUnreadable: 'The credential file cannot be read',
    reasonDesktopNoToken: 'The file holds no usable credential field',
    reasonDesktopEncrypted: 'The fields are encrypted envelopes this plugin does not decrypt',
    reasonExpired: 'The sign-in expired',
    reasonRefreshExpired: 'The renewal credential expired too',
    reasonCredentialRejected: 'The upstream rejected this credential',
    reasonRateLimited: 'Rate limited by the upstream',
    reasonOutOfCredit: 'Out of credits',
    reasonUnknown: 'Unknown reason',
    probeOk: 'Probe passed',
    probeRateLimited: 'Rate limited',
    probeOutOfCredit: 'Out of credits',
    probeRejected: 'Rejected',
    probeFailed: 'Failed',
    probeUnknown: 'Not probed',
    errorLine: '{code}: {message}',
    errorNoCode: '{message}',
    lastProbeAt: 'Probed {time}',
    loginKindWeb: 'browser authorization',
    loginKindQr: 'QR code',
    exportEmpty: 'No account to export.',
    importEmpty: 'Paste some JSON before importing.'
  };

  var loader = globalThis.__ModuleLoader__;
  if (loader === undefined) return;

  loader.load({
    id: BUNDLE_NAME,
    factory: function factory(require) {
      var React = require('react');
      var h = React.createElement;
      // 全局提示需要传送到 body：shell.overlay 自身有层叠上下文（z-index 20），
      // 设置页弹层是 z-index 1000，留在原地会被设置页盖住。旧宿主没有 react-dom
      // 时退回原地渲染，提示仍然可见（只是可能被设置页挡住）。
      var ReactDOM;
      try {
        ReactDOM = require('react-dom');
      } catch (error) {
        ReactDOM = undefined;
      }

      /**
       * 注入一次样式表。
       *
       * 用 `data-plugin-css` 做幂等键而不是 `id`：宿主的热重载会重跑 `apply`，
       * 有键就能就地替换文本，不会在 `<head>` 里叠出第二份声明。
       */
      function injectStyleOnce(key, css) {
        if (typeof document === 'undefined') return;
        var existing = document.querySelector('style[data-plugin-css="' + key + '"]');
        if (existing !== null) {
          existing.textContent = css;
          return;
        }
        var tag = document.createElement('style');
        tag.dataset.pluginCss = key;
        tag.textContent = css;
        document.head.appendChild(tag);
      }

      /** 数字读数：拿不到就给破折号，绝不把 `NaN` 印到界面上。 */
      function credits(value) {
        if (value === undefined || value === null || typeof value !== 'number' || !isFinite(value)) {
          return '—';
        }
        return value.toLocaleString();
      }

      /** 时间读数：契约里一律是 epoch 毫秒，坏值一律退成破折号。 */
      function clock(ms) {
        if (ms === undefined || ms === null || typeof ms !== 'number' || !isFinite(ms)) return '—';
        return new Date(ms).toLocaleString(undefined, {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit'
        });
      }

      /** 只要日期：积分「快过期」提示里时间粒度到天就够了。 */
      function shortDate(ms) {
        if (ms === undefined || ms === null || typeof ms !== 'number' || !isFinite(ms)) return '—';
        return new Date(ms).toLocaleDateString(undefined, { month: '2-digit', day: '2-digit' });
      }

      /** 上下文窗口按 K 显示；缺值时不显示单位，避免出现「undefinedK」。 */
      function contextK(value) {
        if (typeof value !== 'number' || !isFinite(value) || value <= 0) return undefined;
        return String(Math.round(value / 1024));
      }

      /** 取值链，任何一层缺失就返回 undefined，省掉满屏的 `&&`。 */
      function pick(root, path) {
        var node = root;
        for (var index = 0; index < path.length; index += 1) {
          if (node === undefined || node === null) return undefined;
          if (typeof node !== 'object') return undefined;
          node = node[path[index]];
        }
        return node;
      }

      /**
       * 加载阿里云验证码 SDK（幂等）。
       *
       * 与桌面端 1.3.0 用同一份官方脚本、同一个前缀配置；脚本只在第一次点
       * 「领取积分」时加载。加载失败必须把 Promise 拒掉，由界面如实提示，
       * 绝不悄悄降级成空验证码（空串会被上游判 1000201）。
       */
      var captchaSdkPromise;
      var captchaCounter = 0;
      function loadCaptchaSdk() {
        if (captchaSdkPromise !== undefined) return captchaSdkPromise;
        if (typeof window === 'undefined' || typeof document === 'undefined') {
          return Promise.reject(new Error('captcha-sdk-no-window'));
        }
        if (typeof window.initAliyunCaptcha === 'function') return Promise.resolve(window.initAliyunCaptcha);
        window.AliyunCaptchaConfig = { region: 'cn', prefix: CAPTCHA_PREFIX };
        captchaSdkPromise = new Promise(function (resolve, reject) {
          var existing = document.querySelector('script[src="' + CAPTCHA_SDK_URL + '"]');
          var script = existing !== null ? existing : document.createElement('script');
          var settled = false;
          var timer = window.setTimeout(function () { finish(new Error('captcha-sdk-timeout')); }, 15000);
          function finish(error) {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            script.removeEventListener('load', onLoad);
            script.removeEventListener('error', onError);
            if (error !== undefined) {
              if (existing === null && script.parentNode !== null) script.parentNode.removeChild(script);
              captchaSdkPromise = undefined;
              reject(error);
              return;
            }
            if (typeof window.initAliyunCaptcha === 'function') resolve(window.initAliyunCaptcha);
            else {
              if (existing === null && script.parentNode !== null) script.parentNode.removeChild(script);
              captchaSdkPromise = undefined;
              reject(new Error('captcha-sdk-missing'));
            }
          }
          function onLoad() { finish(undefined); }
          function onError() { finish(new Error('captcha-sdk-load-failed')); }
          script.addEventListener('load', onLoad);
          script.addEventListener('error', onError);
          if (existing === null) {
            script.src = CAPTCHA_SDK_URL;
            script.async = true;
            script.setAttribute('data-raccoon-captcha', '');
            document.head.appendChild(script);
          }
        });
        return captchaSdkPromise;
      }

      /** 验证码提示语语言：与界面语言一致，认不出就用国内版中文。 */
      function captchaLanguage() {
        var lang = '';
        if (typeof document !== 'undefined' && document.documentElement !== undefined) {
          lang = String(document.documentElement.lang || '');
        }
        if (lang === '' && typeof navigator !== 'undefined' && typeof navigator.language === 'string') lang = navigator.language;
        if (lang.toLowerCase().indexOf('en') === 0) return 'en';
        if (lang.toLowerCase().indexOf('ja') === 0) return 'ja';
        return 'cn';
      }

      /** 销毁验证码实例：SDK 的销毁方法在不同版本里名字不同，逐个尝试，失败不影响关闭弹层。 */
      function destroyCaptchaInstance(instance) {
        if (instance === undefined || instance === null) return;
        try {
          if (typeof instance.destroyCaptcha === 'function') instance.destroyCaptcha();
          else if (typeof instance.destroy === 'function') instance.destroy();
          else if (typeof instance.hide === 'function') instance.hide();
        } catch (error) {
          void error;
        }
      }

      /**
       * 验证码 SDK 的全局槽位。
       *
       * SDK 是页面级单例（固定 DOM id、window.RMD、canInit），自动领取与手动弹层
       * 不能同时初始化。手动弹层优先：它挂载时会抢占自动尝试，自动这边同步销毁实例
       * 并交还槽位。`listeners` 让自动运行器在槽位空出来后再接着处理下一个账号。
       */
      var captchaSlot = { holder: undefined, cancel: undefined, teardown: undefined, manualCount: 0, listeners: new Set() };

      function captchaNotify() {
        captchaSlot.listeners.forEach(function (listener) {
          try {
            listener();
          } catch (error) {
            void error;
          }
        });
      }

      function captchaRelease(holder) {
        if (captchaSlot.holder !== holder) return;
        captchaSlot.holder = undefined;
        captchaSlot.cancel = undefined;
        captchaSlot.teardown = undefined;
        captchaNotify();
      }

      function captchaReleaseManual() {
        captchaSlot.manualCount = Math.max(0, captchaSlot.manualCount - 1);
        if (captchaSlot.manualCount === 0 && captchaSlot.holder === 'manual') {
          captchaSlot.holder = undefined;
          captchaNotify();
        }
      }

      function captchaAcquireAuto(cancel) {
        if (captchaSlot.holder !== undefined) return false;
        captchaSlot.holder = 'auto';
        captchaSlot.cancel = cancel;
        return true;
      }

      function captchaAcquireManual() {
        if (captchaSlot.holder === 'auto') {
          // 手动弹层要立刻用 SDK：先同步拆掉自动尝试的实例与遮罩（不等 React 卸载），
          // 否则自动那边稍后的 cleanup 会把手动刚初始化的实例销毁。
          var teardown = captchaSlot.teardown;
          captchaSlot.teardown = undefined;
          if (typeof teardown === 'function') {
            try {
              teardown();
            } catch (error) {
              void error;
            }
          }
          var cancel = captchaSlot.cancel;
          captchaSlot.cancel = undefined;
          if (typeof cancel === 'function') {
            try {
              cancel();
            } catch (error) {
              void error;
            }
          }
          // 自动尝试的隐藏样式不能盖住手动弹层：立刻摘掉，不等自动那边卸载。
          try {
            if (typeof document !== 'undefined' && document.documentElement !== undefined) {
              document.documentElement.classList.remove('dsr-captcha-invisible');
            }
          } catch (maskError) {
            void maskError;
          }
        }
        captchaSlot.manualCount += 1;
        captchaSlot.holder = 'manual';
        captchaSlot.cancel = undefined;
        captchaSlot.teardown = undefined;
      }

      /** 北京时间的 `YYYY-MM-DD`：自动领取的幂等键按这个切日。 */
      function beijingDayClient() {
        try {
          var text = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
          if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
        } catch (error) {
          void error;
        }
        var shifted = new Date(Date.now() + 8 * 60 * 60 * 1000);
        var month = shifted.getUTCMonth() + 1;
        var day = shifted.getUTCDate();
        return shifted.getUTCFullYear() + '-' + (month < 10 ? '0' : '') + String(month) + '-' + (day < 10 ? '0' : '') + String(day);
      }

      /** 把 epoch 毫秒换成北京时间的 `YYYY-MM-DD`。 */
      function beijingDayOfClient(ms) {
        if (typeof ms !== 'number' || !isFinite(ms)) return beijingDayClient();
        try {
          var text = new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
          if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
        } catch (error) {
          void error;
        }
        var shifted = new Date(ms + 8 * 60 * 60 * 1000);
        var month = shifted.getUTCMonth() + 1;
        var day = shifted.getUTCDate();
        return shifted.getUTCFullYear() + '-' + (month < 10 ? '0' : '') + String(month) + '-' + (day < 10 ? '0' : '') + String(day);
      }

      /** 签到结果 → 一句可读的展示文字。 */
      function checkinOutcomeText(t, result) {
        if (result === undefined || result === null) return t('checkinOutcomeFailed');
        if (result.outcome === 'claimed') {
          if (typeof result.grantedPoints === 'number') {
            return t('checkinOutcomeClaimed', {
              granted: credits(result.grantedPoints),
              available: credits(result.availablePoints)
            });
          }
          return typeof result.message === 'string' && result.message !== '' ? result.message : t('checkinOutcomeClaimed', { granted: '—', available: '—' });
        }
        if (result.outcome === 'already') return t('checkinOutcomeAlready');
        if (result.outcome === 'captcha-required') return t('checkinOutcomeCaptcha');
        if (result.outcome === 'unsupported') return t('checkinOutcomeUnsupported');
        if (result.outcome === 'cancelled') return t('checkinOutcomeCancelled');
        return typeof result.message === 'string' && result.message !== '' ? result.message : t('checkinOutcomeFailed');
      }

      /**
       * 自动领取的运行记录：按「账号 + 自动签到批次时间」幂等。
       *
       * 放在模块级而不是组件里：自动运行器在 shell.overlay 常驻，设置页切 tab、
       * 关掉重开都不该重新尝试同一批账号。失败也记下，避免每 60 秒轮询重弹。
       */
      var autoClaimLog = { key: '', done: new Map(), attempts: new Map(), nextAt: new Map(), notices: [], seq: 0 };
      /**
       * 每个账号每天最多发起几轮自动尝试。
       *
       * 必须有上限：把账号从 `done` 里移除后会触发重新扫描，而 `reload()` 会让
       * 依赖 status 的效果再跑一遍 —— 没有上限就是一个以网络往返为节奏的死循环，
       * 只会把上游打到限流。
       *
       * **只在真正发起一轮尝试时自增**（见 runner 里的 attempts.set）。验证码失败的
       * 收尾分支不再额外计数：那是同一轮尝试的结局，不是新的一轮。
       */
      var AUTO_CLAIM_MAX_ATTEMPTS = 3;
      /**
       * 两次自动尝试之间的最小间隔。
       *
       * 把账号放回队列后 `reload()` 会立刻重扫，没有闸门时 3 次重试会在几个网络往返
       * 内打完 —— 上游若在限流，这只会把冷却拖得更长，文案里的「稍后」也名不副实。
       */
      var AUTO_CLAIM_RETRY_GAP_MS = 30_000;
      var autoClaimSubscribers = new Set();
      var AUTO_CLAIM_STORE_PREFIX = 'dsh-connect-raccoon/auto-claim/';
      /** 尝试次数的存储前缀；与 done 分开，避免破坏已发布版本的旧数据格式。 */
      var AUTO_CLAIM_ATTEMPT_PREFIX = 'dsh-connect-raccoon/auto-claim-attempts/';

      function autoClaimEmit() {
        autoClaimSubscribers.forEach(function (listener) {
          try {
            listener();
          } catch (error) {
            void error;
          }
        });
      }

      function autoClaimReset(key) {
        if (autoClaimLog.key === key) return;
        autoClaimLog.key = key;
        autoClaimLog.done = new Map();
        autoClaimLog.attempts = new Map();
        // 退避闸门是内存态：换日必须清掉，否则昨天的 nextAt 会把今天的账号挡住。
        autoClaimLog.nextAt = new Map();
        autoClaimLog.notices = [];
        // 已尝试的账号落 localStorage：页面刷新/重启后不把同一天的失败再自动重试一遍。
        try {
          if (typeof window !== 'undefined' && window.localStorage !== undefined) {
            var raw = window.localStorage.getItem(AUTO_CLAIM_STORE_PREFIX + key);
            if (typeof raw === 'string' && raw !== '') {
              var parsed = JSON.parse(raw);
              if (Array.isArray(parsed)) {
                parsed.forEach(function (id) {
                  if (typeof id === 'string' && id !== '') autoClaimLog.done.set(id, true);
                });
              }
            }
            // 读回当天已经用掉的尝试次数（刷新页面后上限仍然有效）。
            // 单独 try/catch：这份计数坏掉只该让上限失效，不能连带把上面的 done 记录
            // 一起吞掉（否则同一天会对已处理过的账号重新弹验证）。
            try {
              var rawAttempts = window.localStorage.getItem(AUTO_CLAIM_ATTEMPT_PREFIX + key);
              if (typeof rawAttempts === 'string' && rawAttempts !== '') {
                var parsedAttempts = JSON.parse(rawAttempts);
                if (parsedAttempts !== null && typeof parsedAttempts === 'object' && !Array.isArray(parsedAttempts)) {
                  Object.keys(parsedAttempts).forEach(function (id) {
                    var value = parsedAttempts[id];
                    if (typeof value === 'number' && value > 0) autoClaimLog.attempts.set(id, value);
                  });
                }
              }
            } catch (attemptError) {
              void attemptError;
            }
            // 旧日期的记录清掉，别让 localStorage 无限增长。
            var stale = [];
            for (var index = 0; index < window.localStorage.length; index += 1) {
              var storedKey = window.localStorage.key(index);
              if (typeof storedKey !== 'string') continue;
              var isOurKey = storedKey.indexOf(AUTO_CLAIM_STORE_PREFIX) === 0
                || storedKey.indexOf(AUTO_CLAIM_ATTEMPT_PREFIX) === 0;
              if (!isOurKey) continue;
              if (storedKey === AUTO_CLAIM_STORE_PREFIX + key) continue;
              if (storedKey === AUTO_CLAIM_ATTEMPT_PREFIX + key) continue;
              stale.push(storedKey);
            }
            stale.forEach(function (storedKey) { window.localStorage.removeItem(storedKey); });
          }
        } catch (error) {
          void error;
        }
        autoClaimEmit();
      }

      /**
       * 这一步失败是否值得当天再试一次。
       *
       * 白名单只认三类「等一会儿真的会好」的原因：凭证过期、限流、上游 5xx/网关抖动。
       * 验证码本身失败（captcha-*）与未知原因一律不放回队列 —— 前者再试也是同样结果，
       * 后者多半是验证码没通过但上游没给稳定码；这两类必须立刻给「手动验证」入口。
       *
       * @param result - `checkin-prepare` 的 result（可能是 undefined）。
       * @returns 值得重试为 true。
       */
      function autoClaimRetryable(result) {
        // 只有「拿到 result」时才算一次真实的上游答复；没有 result 是网络层失败，值得再试。
        if (result === undefined || result === null) return true;
        if (result.outcome === 'unsupported' || result.outcome === 'cancelled') return false;
        if (result.outcome === 'already') return false;
        // 白名单而不是黑名单：宿主在文本兜底识别验证码时会给出 code=null、retry=null
        // （见 runtime.ts 的 checkinPrepare catch 分支），黑名单会把这种「其实是验证码没通过」
        // 的情况当成瞬时故障，重试 3 次后仍然不给「手动验证」入口 —— 用户彻底卡死。
        // 因此未知原因一律不重试：宁可立刻把可见弹层摆出来。
        // 白名单：claim-expired（宿主凭证 TTL 到期，重新 prepare 即可）、
        // rate-limited（上游限流，退避后恢复）、upstream-error（5xx / 网关抖动）、
        // network-error / timeout（断网、请求超时 —— 最典型的瞬时故障，见 errors.ts）。
        // 漏掉后两个会让一次断网就把账号判成「当天不可重试」，与退避重试的初衷相反。
        var code = typeof result.code === 'string' ? result.code : '';
        if (
          code === 'claim-expired'
          || code === 'rate-limited'
          || code === 'upstream-error'
          || code === 'network-error'
          || code === 'timeout'
        ) return true;
        return result.retry === 'prepare';
      }

      function autoClaimSaveDone() {
        try {
          if (typeof window === 'undefined' || window.localStorage === undefined) return;
          if (autoClaimLog.key === '') return;
          var ids = [];
          autoClaimLog.done.forEach(function (_value, id) { ids.push(id); });
          window.localStorage.setItem(AUTO_CLAIM_STORE_PREFIX + autoClaimLog.key, JSON.stringify(ids));
          // 尝试次数一起落盘：只存内存的话，用户刷新页面计数就归零，
          // 「当天最多 N 次」的上限形同虚设，跨刷新仍会被反复打扰。
          var attempts = {};
          autoClaimLog.attempts.forEach(function (value, id) {
            if (typeof value === 'number' && value > 0) attempts[id] = value;
          });
          window.localStorage.setItem(AUTO_CLAIM_ATTEMPT_PREFIX + autoClaimLog.key, JSON.stringify(attempts));
        } catch (error) {
          void error;
        }
      }

      function autoClaimPushNotice(tone, text, action) {
        autoClaimLog.seq += 1;
        var notice = { id: autoClaimLog.seq, tone: tone, text: text };
        // action 只存纯数据（账号 + 文案），不存组件闭包：提示放在模块级日志里，
        // 可能跨实例重挂载被下一位运行器读到，按钮点击时要调用当前运行器的 openManual。
        if (action !== undefined) notice.action = action;
        autoClaimLog.notices = autoClaimLog.notices.concat([notice]).slice(-4);
        autoClaimEmit();
        // 返回 id：调用方需要在「后续动作成功」时精确收掉这一条（而不是收掉全部）。
        return notice.id;
      }

      function autoClaimDismiss(id) {
        autoClaimLog.notices = autoClaimLog.notices.filter(function (item) {
          return item.id !== id;
        });
        autoClaimEmit();
      }

      /**
       * 自动签到跑出「需验证」后，浏览器这侧的自动补领队列。
       *
       * 宿主的自动签到只会 prepare 并如实报 captcha-required；真正领取需要浏览器里的
       * 阿里云验证码。这个运行器常驻 `shell.overlay`，发现「自动来源 + 可领」就走
       * prepare → 验证码 → claim。
       *
       * 注意：验证码弹窗**必须留在可见视口内**（离屏会被上游判 captcha_invalid，
       * 见样式表注释），且自动失败会直接打开可见弹层 —— 不再是「静默补领」。
       */
      function autoClaimWanted(status, t) {
        if (status === undefined || status === null) return [];
        if (status.state === undefined || status.state === null || status.state.autoCheckin !== true) return [];
        var checkin = status.checkin;
        if (checkin === undefined || checkin === null) return [];
        if (checkin.source !== 'auto') return [];
        if (!Array.isArray(checkin.results)) return [];
        var accounts = Array.isArray(status.accounts) ? status.accounts : [];
        var wanted = [];
        checkin.results.forEach(function (item) {
          if (item === null || typeof item !== 'object') return;
          if (item.outcome !== 'captcha-required') return;
          if (item.retry === 'prepare') return;
          var account = accountById(accounts, item.accountId);
          if (account !== undefined && account.canCheckin === false) return;
          wanted.push({ accountId: item.accountId, name: accountLabel(t, account) });
        });
        return wanted;
      }
      /** 把动作错误对象渲染成一句可读的话；只有 message 时不留空括号。 */
      function errorText(t, error) {
        if (error === undefined || error === null) return '';
        var message = typeof error.message === 'string' && error.message !== '' ? error.message : t('reasonUnknown');
        if (typeof error.code === 'string' && error.code !== '') {
          return t('errorLine', { code: error.code, message: message });
        }
        return t('errorNoCode', { message: message });
      }

      /**
       * 分类原因码 → 文案键。
       *
       * 契约 §五 的分类码是稳定标识，只在这里映射一次：账号行与诊断页共用同一套，
       * 复制两份以后必然有一处落后，界面会自相矛盾。
       */
      function reasonKey(code) {
        if (code === 'desktop-missing') return 'reasonDesktopMissing';
        if (code === 'desktop-unreadable') return 'reasonDesktopUnreadable';
        if (code === 'desktop-no-token') return 'reasonDesktopNoToken';
        if (code === 'desktop-encrypted') return 'reasonDesktopEncrypted';
        if (code === 'expired') return 'reasonExpired';
        if (code === 'refresh-expired') return 'reasonRefreshExpired';
        if (code === 'credential-rejected') return 'reasonCredentialRejected';
        if (code === 'rate-limited') return 'reasonRateLimited';
        if (code === 'out-of-credit') return 'reasonOutOfCredit';
        return 'reasonUnknown';
      }

      /** 探测结论码 → 文案键（`lastProbe.outcome`，见契约 §二）。 */
      function probeKey(code) {
        if (code === 'ok') return 'probeOk';
        if (code === 'rate-limited') return 'probeRateLimited';
        if (code === 'out-of-credit') return 'probeOutOfCredit';
        if (code === 'rejected') return 'probeRejected';
        if (code === 'failed') return 'probeFailed';
        return 'probeUnknown';
      }

      /**
       * 可勾选的思考档位，顺序与宿主 `src/constants.ts` 的 `EFFORT_LEVELS` 一致。
       *
       * `off` 不在列表里：关闭思考始终可选，不需要勾选。浏览器半边是经典脚本，
       * 不能 import 那个常量，所以这里手抄一份；顺序只影响勾选框的排列。
       */
      var EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

      /**
       * 状态里的「模型 id → 勾选档位」表；读不到或形状不对时当空表。
       *
       * 过滤掉不认识的档位：旧页面 / 手改状态文件都可能留下它们，
       * 原样渲染会得到一个勾不上也取消不掉的复选框。
       */
      function effortSelectionOf(status) {
        var raw = status !== undefined && status !== null && status.state !== undefined && status.state !== null
          ? status.state.effortLevelsByModel
          : undefined;
        var out = {};
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
        Object.keys(raw).forEach(function (id) {
          // 保留键不能当映射键：`out['__proto__'] = …` 会改原型而不是写属性。
          if (id === '__proto__' || id === 'constructor' || id === 'prototype') return;
          if (!Array.isArray(raw[id])) return;
          var levels = EFFORT_LEVELS.filter(function (level) { return raw[id].indexOf(level) >= 0; });
          if (levels.length > 0) out[id] = levels;
        });
        return out;
      }

      /**
       * 模型行的「思考档位」单元格：逐档勾选框。
       *
       * 勾上的档位会出现在该模型的思考强度选择器里（宿主把它写进 pi-ai 的
       * `thinkingLevelMap`，未勾的显式置空）。全部不勾 = 不显示档位控件。
       */
      function effortCell(t, model, selection, busy, onToggle) {
        var chosen = Array.isArray(selection[model.id]) ? selection[model.id] : [];
        return h(
          'div',
          { className: 'dsr-effort' },
          EFFORT_LEVELS.map(function (level) {
            return h(
              'label',
              { className: 'dsr-check', key: level },
              h('input', {
                type: 'checkbox',
                checked: chosen.indexOf(level) >= 0,
                disabled: busy,
                onChange: function (event) {
                  onToggle(model.id, level, event.target.checked);
                }
              }),
              level
            );
          })
        );
      }

      /** 账号来源码 → 文案键（`source`：desktop | web | qr | import）。 */
      function sourceKey(code) {
        if (code === 'desktop') return 'sourceDesktop';
        if (code === 'web') return 'sourceWeb';
        if (code === 'qr') return 'sourceQr';
        if (code === 'import') return 'sourceImport';
        return 'sourceUnknown';
      }

      /** 目录来源码 → 文案键（`catalog.source`：live | saved | fallback）。 */
      function catalogSourceKey(code) {
        if (code === 'live') return 'sourceLive';
        if (code === 'saved') return 'sourceSaved';
        return 'sourceBuiltin';
      }

      /** 账号的显示名：契约给了 `label`，缺了才退到昵称与兜底名。 */
      function accountLabel(t, account) {
        if (account === undefined || account === null) return t('accountFallback');
        if (typeof account.label === 'string' && account.label !== '') return account.label;
        if (typeof account.nickname === 'string' && account.nickname !== '') return account.nickname;
        return t('accountFallback');
      }

      /** 按 id 找账号；找不到返回 undefined，调用方据此显示占位而不是空串。 */
      function accountById(accounts, id) {
        if (!Array.isArray(accounts) || typeof id !== 'string') return undefined;
        for (var index = 0; index < accounts.length; index += 1) {
          if (accounts[index] !== null && typeof accounts[index] === 'object' && accounts[index].id === id) {
            return accounts[index];
          }
        }
        return undefined;
      }

      /** 当前可用的总积分：优先手选账号，其次实际生效账号，再退回第一条读得到余额的。 */
      function pillTotal(status) {
        if (status === undefined || status === null) return undefined;
        var accounts = Array.isArray(status.accounts) ? status.accounts : [];
        var chosen =
          accountById(accounts, status.currentAccountId) ||
          accountById(accounts, status.effectiveAccountId);
        if (chosen !== undefined) {
          var direct = pick(chosen, ['credits', 'total']);
          if (typeof direct === 'number') return direct;
        }
        for (var index = 0; index < accounts.length; index += 1) {
          var total = pick(accounts[index], ['credits', 'total']);
          if (typeof total === 'number') return total;
        }
        return undefined;
      }

      /** 把动作返回的 `status` 信封写回快照：省掉一次「动作后再 GET」的往返。 */
      function applyStatus(status, atLifecycle) {
        // 唯一写快照的入口也要看生命周期：不带 signal 的动作（签到、导出、refresh）
        // 晚到的响应同样不能把 teardown 清空的快照复活，也不能跨代覆盖新读数。
        if (disposed || atLifecycle !== lifecycle) return false;
        if (status === undefined || status === null || typeof status !== 'object') return false;
        snapshot = status;
        emit();
        return true;
      }

      /**
       * 把动作返回的 `login` 信封合并进快照。
       *
       * `login-status` 的返回只含登录会话，不含整份状态文档；不合并的话登录页要等到
       * 下一次 60 秒轮询才会动，用户会以为按钮没生效。
       */
      function applyLogin(login, atLifecycle) {
        if (disposed || atLifecycle !== lifecycle) return false;
        if (login === undefined || login === null || typeof login !== 'object') return false;
        var base = snapshot === undefined || snapshot === null ? {} : snapshot;
        var next = {};
        Object.keys(base).forEach(function (key) {
          next[key] = base[key];
        });
        next.login = login;
        snapshot = next;
        emit();
        return true;
      }

      var listeners = new Set();
      var snapshot;
      // 设置写回的串行队列与档位最新意图。刻意放在组件外：关闭设置页会让
      // ModelsTab 卸载，放在组件里的 ref 会连同未执行的写回一起消失，
      // 用户点过的勾选既不落盘也不提示。它们与 snapshot 同生命周期。
      var settingsWriteRef;
      var effortDraftRef;
      /** 队列里在途写回的 AbortController；插件停用时统一中止。 */
      var settingsControllers = new Set();
      /**
       * 插件是否已停用。
       *
       * teardown 之后队列里可能还有没开始的任务：它们必须静默出队，不能再发请求、
       * 也不能把返回的 status 写回已清空的 snapshot（那会让重新启用时先看到旧读数）。
       */
      var disposed = false;
      /**
       * 每次 apply 的代号。
       *
       * 宿主热重载会重跑 apply：若旧 effect 的 teardown 在新 apply 之后才执行，
       * 它不能把新实例的 disposed / listeners / snapshot 一起清掉。teardown 只清理
       * 自己那一代。
       */
      var lifecycle = 0;
      var ticker;
      var inflight;
      var inflightController;
      var polling = true;

      function emit() {
        listeners.forEach(function (listener) {
          try {
            listener(snapshot);
          } catch (error) {
            console.error('[dsh-connect-raccoon] 订阅者抛错（已忽略，不影响其它界面）：', error);
          }
        });
      }

      /**
       * 读一次状态。
       *
       * 复用同一个 `inflight`：设置页与胶囊同时挂载时会各触发一次加载，并发的两份
       * 请求没有意义；共享同一个 promise 还能保证顺序（后到的不会覆盖先到的）。
       */
      function loadStatus() {
        if (inflight !== undefined) return inflight;
        var requestLifecycle = lifecycle;
        var controller = typeof AbortController === 'function' ? new AbortController() : undefined;
        var options = { headers: { accept: 'application/json' } };
        if (controller !== undefined) options.signal = controller.signal;
        inflightController = controller;
        var promise = fetch(STATUS_PATH, options)
          .then(function (response) {
            if (!response.ok) return undefined;
            return response.json();
          })
          .then(function (document) {
            if (document === undefined || document === null) return undefined;
            // 停用后晚到的轮询响应不能复活已清空的快照（没有 AbortController 时中止是空操作）；
            // 跨代同理：新 apply 之后旧请求才回来，也不能盖掉新一代的读数。
            if (disposed || requestLifecycle !== lifecycle) return undefined;
            snapshot = document;
            emit();
            return document;
          })
          .catch(function (error) {
            // 一次轮询失败不值得把读数清空：保留上一次的值，等下一轮自愈。
            if (error !== undefined && error !== null && error.name === 'AbortError') return undefined;
            return undefined;
          })
          .then(function (document) {
            // 收尾也要按代判断：旧请求晚到时，inflight 可能已经指向新代的请求，
            // 无条件清空会让新代失去去重与中止能力。
            if (requestLifecycle === lifecycle) {
              inflight = undefined;
              inflightController = undefined;
            }
            return document;
          });
        inflight = promise;
        return promise;
      }

      /** 卸载/停用时掐掉在途请求：晚到的响应不该再写进已经清空的快照。 */
      function abortInflight() {
        if (inflightController === undefined) return;
        try {
          inflightController.abort();
        } catch (error) {
          void error;
        }
        inflightController = undefined;
        inflight = undefined;
      }

      /**
       * 把共享 store 清回初始态。
       *
       * apply 与 teardown 都调用它：代号守卫会让旧 teardown 跳过清理，
       * 所以新 apply 必须自己先把上一代可能残留的定时器、队列、草稿与快照收掉，
       * 否则「跳过清理」就变成「没人清理」。
       */
      function resetStore() {
        stopTicker();
        abortInflight();
        settingsControllers.forEach(function (controller) {
          try { controller.abort(); } catch (error) { void error; }
        });
        settingsControllers.clear();
        settingsWriteRef = undefined;
        effortDraftRef = undefined;
        listeners.clear();
        snapshot = undefined;
        // 轮询开关是模块级、跨代存活，而设置页的组件 state 每次重挂载都回到 true；
        // 不复位的话界面显示「轮询中」但 startTicker 被 !polling 挡掉，读数不再自动刷新。
        polling = true;
      }

      /** 启动 ticker；重复调用只保留一个定时器。 */
      function startTicker() {
        if (ticker !== undefined) return;
        if (!polling) return;
        ticker = setInterval(function () {
          void loadStatus();
        }, POLL_INTERVAL_MS);
      }

      function stopTicker() {
        if (ticker === undefined) return;
        clearInterval(ticker);
        ticker = undefined;
      }

      /** 诊断页的开关：关掉之后界面不再自动刷新，但手动「刷新」仍然有效。 */
      function setPolling(on) {
        polling = on === true;
        if (polling) startTicker();
        else stopTicker();
      }

      /** 订阅状态；返回退订函数。首个订阅者负责起 ticker，末个退订负责停。 */
      function watch(listener) {
        listeners.add(listener);
        if (listeners.size === 1) {
          void loadStatus();
          startTicker();
        }
        return function () {
          listeners.delete(listener);
          if (listeners.size === 0) stopTicker();
        };
      }

      /** 组件侧读数入口：返回 `[status, reload]`。依赖数组为空是有意的，订阅只建一次。 */
      function useStatus() {
        var state = React.useState(snapshot);
        var status = state[0];
        var setStatus = state[1];
        React.useEffect(function () {
          // 挂载时先把当前快照铺上：store 里可能已经有值（另一块界面先加载完了）。
          setStatus(snapshot);
          return watch(setStatus);
        }, []);
        return [
          status,
          function () {
            void loadStatus();
          }
        ];
      }

      /**
       * 自动补领运行器：常驻 `shell.overlay`，不渲染可见弹层。
       *
       * 宿主自动签到只 prepare 并报 `captcha-required`；这里接着用阿里云验证码把
       * `claim` 走完，成功或失败都在右上角给一条可关闭的提示。
       *
       * 行为边界（改代码前先读这段，注释与实现必须同步）：
       * 1. 验证码弹窗**必须留在可见视口内**，离屏/无头一律被上游判 captcha_invalid
       *    （2026-12-19 实测）。所以这里只降低不透明度，不挪位置。
       * 2. 自动尝试失败会直接打开**可见**弹层交给用户 —— 静默路径不可能成功。
       * 3. 每个账号每天最多发起 AUTO_CLAIM_MAX_ATTEMPTS 轮，两轮之间至少隔
       *    AUTO_CLAIM_RETRY_GAP_MS，避免限流下无间隔连打。
       * 4. 到上限或不可重试时，一定留一条带「手动验证」按钮的提示，绝不静默跳过。
       */
      function AutoClaimRunner(props) {
        var t = props.t;
        var state = useStatus();
        var status = state[0];
        var reload = state[1];
        var noticeState = React.useState(function () {
          return autoClaimLog.notices.slice();
        });
        var notices = noticeState[0];
        var setNotices = noticeState[1];
        var pendingState = React.useState(undefined);
        var pending = pendingState[0];
        var setPending = pendingState[1];
        // 自动验证失败后退到可见弹层：用户能拖滑块，这条路径在真实应用里验证过能领到。
        var manualState = React.useState(undefined);
        var manual = manualState[0];
        var setManual = manualState[1];
        var pendingRef = React.useRef(undefined);
        pendingRef.current = pending;
        var workingRef = React.useRef(false);
        var aliveRef = React.useRef(true);
        var tryingRef = React.useRef(undefined);
        // 已经拿到领取结果的账号：之后即使被手动弹层抢占，也不能把它从「已处理」里回滚，
        // 否则下一次轮询会拿 already 的结果再弹一条误导性提示。
        var claimedRef = React.useRef('');
        /** 退避闸门的一次性唤醒句柄；重排时先清掉旧的，避免堆定时器。 */
        var retryWakeRef = React.useRef(undefined);
        var slotState = React.useState(0);
        var slotTick = slotState[0];
        var setSlotTick = slotState[1];

        React.useEffect(function () {
          aliveRef.current = true;
          function onNotices() {
            setNotices(autoClaimLog.notices.slice());
          }
          function onSlot() {
            setSlotTick(function (value) { return value + 1; });
          }
          autoClaimSubscribers.add(onNotices);
          captchaSlot.listeners.add(onSlot);
          onNotices();
          return function () {
            aliveRef.current = false;
            // 退避唤醒定时器跟着组件走：不清理的话卸载后还会触发一次 reload。
            if (retryWakeRef.current !== undefined) {
              window.clearTimeout(retryWakeRef.current);
              retryWakeRef.current = undefined;
            }
            autoClaimSubscribers.delete(onNotices);
            captchaSlot.listeners.delete(onSlot);
            // 插件停用时不能把验证码槽位留在「自动占用」上。
            if (captchaSlot.holder === 'auto') captchaRelease('auto');
          };
        }, []);


        /**
         * 在退避闸门到期时自己叫醒一次。
         *
         * 没有它，重试只能等下一次 60 秒轮询触发 effect；用户在诊断页关掉自动刷新后
         * 就没有轮询了，闸门期间被跳过的账号会一直没人处理。
         *
         * 唤醒按「最早到期时间」重排，而不是每次新排一个覆盖旧句柄：批量签到里多个
         * 账号会前后脚进入退避，单句柄会被后来的覆盖，先到的那个只能等下一轮轮询。
         * 回调里统一 reload 一次，effect 重扫时按各自的 nextAt 决定谁可以重试。
         */
        function scheduleRetryWake() {
          if (typeof window === 'undefined') return;
          if (autoClaimLog.nextAt.size === 0) return;
          // 顺手清掉已过期的条目：不清的话它们会一直留在表里，让下面的递归排出一个
          // delay≈1000 的定时器反复空转（每次都 reload，却没人真的可以重试）。
          var cutoff = Date.now();
          autoClaimLog.nextAt.forEach(function (at, id) {
            if (typeof at !== 'number' || at <= cutoff) autoClaimLog.nextAt.delete(id);
          });
          if (autoClaimLog.nextAt.size === 0) return;
          // 取最早的那个到期时间；没有到期项就不排。
          var earliest = undefined;
          autoClaimLog.nextAt.forEach(function (at) {
            if (typeof at !== 'number') return;
            if (earliest === undefined || at < earliest) earliest = at;
          });
          if (earliest === undefined) return;
          var delay = Math.max(0, earliest - Date.now()) + 1000;
          if (retryWakeRef.current !== undefined) {
            window.clearTimeout(retryWakeRef.current);
            retryWakeRef.current = undefined;
          }
          retryWakeRef.current = window.setTimeout(function () {
            retryWakeRef.current = undefined;
            if (!aliveRef.current) return;
            // 只是「重新读一次状态」，让依赖 status 的效果自己重扫；闸门是否放行由它判断。
            void reload();
            // 还有没到期的账号就继续排下一次唤醒。
            scheduleRetryWake();
          }, delay);
        }

        /**
         * 一次自动尝试结束：收掉「正在尝试」提示。
         *
         * `release=false` 用于「验证码组件还在卸载路上」的收尾：槽位必须等它的
         * cleanup 真正销毁 SDK 实例之后再释放，否则手动弹层会在这个窗口里
         * 看到空槽位并另起一个实例，两个单例撞在一起。
         */
        function finishAttempt(release) {
          workingRef.current = false;
          if (tryingRef.current !== undefined) {
            autoClaimDismiss(tryingRef.current);
            tryingRef.current = undefined;
          }
          if (release !== false) captchaRelease('auto');
        }

        /**
         * 丢弃当前在途的自动尝试：复位 working/pending/trying，并把账号放回队列。
         *
         * 两处需要它：① 手动弹层抢占时（captchaSlot 的 cancel 回调）；
         * ② `openManual` 直接打开可见弹层时。
         *
         * ② 以前漏了，造成真实的状态冲突：`setManual` 会卸载在途的自动 CaptchaDialog，
         * 而它的 cleanup 先 `captchaRelease('auto')` 清空槽位；等手动弹层挂载执行
         * `captchaAcquireManual()` 时 holder 已不是 'auto'，抢占清理分支被跳过 ——
         * workingRef/pendingRef 残留，那个账号要等 45s 超时才自愈。
         *
         * **注意它不释放验证码槽位**（`captchaRelease('auto')`）：调用方必须保证那份
         * 在途状态随后会被真正卸载或接管。当前两个调用点都满足：
         *   ① openManual → 紧接着 setManual 卸载自动弹层，cleanup 释放槽位；
         *   ② captchaAcquireAuto 的 cancel → 由 captchaAcquireManual 接管槽位。
         * 将来若新增调用点，请确认这一点，否则会留下 holder='auto' 把后续尝试全挡住。
         *
         * @param accountId - 被丢弃的自动尝试对应的账号 id。
         */
        function discardInFlightAuto(accountId) {
          workingRef.current = false;
          // 还没拿到结果就丢弃：把账号放回队列，等槽位空出来再试。
          if (claimedRef.current !== accountId) {
            autoClaimLog.done.delete(accountId);
            autoClaimSaveDone();
          }
          if (pendingRef.current !== undefined) {
            pendingRef.current = undefined;
            setPending(undefined);
          }
          if (tryingRef.current !== undefined) {
            autoClaimDismiss(tryingRef.current);
            tryingRef.current = undefined;
          }
        }

        /**
         * 打开可见验证码弹层（失败兜底）：先 prepare 拿积分与凭证，再挂载对话框。
         *
         * @param accountId - 账号 id。
         * @param accountName - 显示名。
         * @param quiet - 兼容旧调用签名保留，当前未使用（失败提示一律如实发出）。
         * @param onOpened - 弹层真正挂载成功后的回调；用于「打开成功后才收掉原提示」，
         *   避免打开失败时提示先消失、用户以为点了没反应。
         */
        function openManual(accountId, accountName, quiet, onOpened) {
          void quiet;
          void act('checkin-prepare', { accountId: accountId }).then(function (response) {
            // 请求在途时运行器可能已经卸载；跨代回调不能写状态或污染共享提示日志。
            if (!aliveRef.current) return;
            var result = response !== undefined && response !== null ? response.result : undefined;
            if (
              response !== undefined && response !== null && response.ok === true
              && result !== undefined && result !== null && result.outcome === 'ready'
            ) {
              // 打开可见弹层会卸载在途的自动 CaptchaDialog，必须先把那份在途状态显式丢掉：
              // 它的 cleanup 会先 captchaRelease('auto') 清空槽位，等手动弹层挂载执行
              // captchaAcquireManual() 时 holder 已不是 auto，抢占清理分支被跳过 ——
              // workingRef/pendingRef 就会残留，那个账号要等 45 秒超时才自愈。
              //
              // 要点：不管账号是否相同都要清。被卸载的是**当前挂载的那个**弹层，
              // 它可能已经不是本次请求的账号（pendingRef 是每帧覆盖的活引用）；
              // 放回队列时用**它自己的** id，不能用本次请求的 id，否则会误伤新尝试。
              var inflight = pendingRef.current;
              if (inflight !== undefined) discardInFlightAuto(inflight.accountId);
              setManual({ accountId: accountId, accountName: accountName, points: result.points });
              // 弹层已经挂上，这时才允许调用方收掉它那条提示。
              if (typeof onOpened === 'function') {
                try {
                  onOpened();
                } catch (callbackError) {
                  void callbackError;
                }
              }
              return;
            }
            // 自动尝试失败后用户自己已经领过：如实报「不用领」，而不是空原因的「领取失败」。
            if (result !== undefined && result !== null && result.outcome === 'already') {
              autoClaimPushNotice('ok', t('autoClaimAlready', { name: accountName }));
              return;
            }
            var message = result !== undefined && result !== null && typeof result.message === 'string' && result.message !== ''
              ? result.message
              : errorText(t, response === undefined || response === null ? undefined : response.error);
            // 这里没拿到 ready，意味着**弹层根本没打开**。用专门的文案说清楚，
            // 并给出可执行路径 —— 复用「自动领取失败」会让人误以为又失败了一次。
            // 不挂按钮：调用方（onClose）那条已经带了同样的「手动验证」入口。
            autoClaimPushNotice('bad', t('autoClaimManualUnavailable', { message: message }));
          }, function () {
            if (!aliveRef.current) return;
            // 同上：请求失败 = 弹层没打开，必须如实说，不能沉默。
            autoClaimPushNotice('bad', t('autoClaimManualUnavailable', { message: t('checkinVerifyFailed') }));
          });
        }

        React.useEffect(function () {
          if (typeof document === 'undefined' || typeof window === 'undefined') return;
          if (status === undefined || status === null) return;
          var checkin = status.checkin;
          if (checkin === undefined || checkin === null) return;
          // 幂等键优先用宿主记的「自动签到批次日期」（lastAutoCheckinDay）：它只在
          // 自动签到真的跑过时变，单次 claim 刷新 lastRunAtMs 不会把键切到第二天。
          // 跨零点补领时这正是要的行为：同一批继续处理，而不是清空重来。
          if (typeof checkin.lastRunAtMs !== 'number') return;
          // 太久以前的批次不再自动补领（凭证早已过期，弹验证码只会打扰用户）。
          if (Date.now() - checkin.lastRunAtMs > 24 * 60 * 60 * 1000) return;
          var batchDay = status.state !== undefined && status.state !== null
            && typeof status.state.lastAutoCheckinDay === 'string' && status.state.lastAutoCheckinDay !== ''
            ? status.state.lastAutoCheckinDay
            : beijingDayOfClient(checkin.lastRunAtMs);
          var day = batchDay;
          if (autoClaimLog.key !== day) autoClaimReset(day);
          if (pendingRef.current !== undefined || workingRef.current) return;
          var wanted = autoClaimWanted(status, t);
          var next;
          for (var index = 0; index < wanted.length; index += 1) {
            var candidateId = wanted[index].accountId;
            if (autoClaimLog.done.has(candidateId)) continue;
            // 当天尝试次数到顶就放弃这个账号：放回队列 + reload 会立刻重扫，
            // 没有这个上限就是一个以网络往返为节奏的死循环。
            if ((autoClaimLog.attempts.get(candidateId) || 0) >= AUTO_CLAIM_MAX_ATTEMPTS) continue;
            // 退避闸门：上次失败后要等够间隔再试，否则几次重试会在几个网络往返内打完，
            // 上游正在限流时只会把冷却拖得更长。
            if ((autoClaimLog.nextAt.get(candidateId) || 0) > Date.now()) continue;
            next = wanted[index];
            break;
          }
          if (next === undefined) return;
          // 手动弹层占着验证码时先等它用完；它释放后 onSlot 会触发重扫。
          if (!captchaAcquireAuto(function () {
            if (!aliveRef.current) return;
            // 被手动弹层抢占：把这次在途尝试整体丢掉（放回队列，等槽位空出来再试）。
            discardInFlightAuto(next.accountId);
          })) return;
          claimedRef.current = '';
          autoClaimLog.done.set(next.accountId, true);
          autoClaimLog.attempts.set(next.accountId, (autoClaimLog.attempts.get(next.accountId) || 0) + 1);
          autoClaimSaveDone();
          workingRef.current = true;
          autoClaimPushNotice('info', t('autoClaimTrying', { name: next.name }));
          tryingRef.current = autoClaimLog.seq;
          void act('checkin-prepare', { accountId: next.accountId }).then(function (response) {
            if (!aliveRef.current) return;
            // 请求在途时被手动弹层抢占：这次结果作废，槽位空出来后由效果重扫再试。
            if (captchaSlot.holder !== 'auto') return;
            var result = response !== undefined && response !== null ? response.result : undefined;
            if (
              response !== undefined && response !== null && response.ok === true
              && result !== undefined && result !== null && result.outcome === 'ready'
            ) {
              var nextPending = { accountId: next.accountId, accountName: next.name, points: result.points };
              pendingRef.current = nextPending;
              setPending(nextPending);
              return;
            }
            finishAttempt();
            if (result !== undefined && result !== null && result.outcome === 'already') {
              autoClaimPushNotice('ok', t('autoClaimAlready', { name: next.name }));
            } else {
              // 除 already 外一律落到这里：包括 unsupported / cancelled。
              // 此前这两类被显式排除，结果是「不重试、不提示、不给手动入口」，
              // 而账号还留在 done 里被永久跳过 —— 与「绝不静默」的目标直接矛盾。
              var message = result !== undefined && result !== null && typeof result.message === 'string' && result.message !== ''
                ? result.message
                : errorText(t, response === undefined || response === null ? undefined : response.error);
              // prepare 失败（凭证过期/限频等瞬时原因）不算「已处理」：放回队列让下一轮重试。
              // 否则一次瞬时失败会让这个账号当天彻底放弃 —— 这是「自动签到看起来不生效」的
              // 另一半原因（另一半是把验证码弹窗挪出了视口，见样式表注释）。
              var used = autoClaimLog.attempts.get(next.accountId) || 0;
              if (autoClaimRetryable(result) && used < AUTO_CLAIM_MAX_ATTEMPTS) {
                autoClaimLog.done.delete(next.accountId);
                // 排一个真正的「稍后」：轮询 60 秒一轮，闸门让重试至少隔 30 秒。
                autoClaimLog.nextAt.set(next.accountId, Date.now() + AUTO_CLAIM_RETRY_GAP_MS);
                // 闸门到期后自己唤醒一次：否则重试完全依赖 60 秒轮询，用户在诊断页
                // 关掉自动刷新时这个账号就再也没人叫醒它（只能刷新页面脱困）。
                scheduleRetryWake();
                autoClaimSaveDone();
                autoClaimPushNotice('info', t('autoClaimRetrying', { name: next.name, message: message }));
              } else if (result !== undefined && result !== null && result.outcome === 'unsupported') {
                // 企业版/教育版：上游本来就没有个人签到权益，给「手动验证」只会让人白点。
                autoClaimPushNotice('info', t('autoClaimUnsupported', { name: next.name }));
              } else if (result !== undefined && result !== null && result.outcome === 'cancelled') {
                // cancelled 只会在宿主已卸载时出现（runtime 的 disposed 分支）。
                // 此时点「手动验证」必然再失败一次，给按钮是误导，留一句中性说明即可。
                autoClaimPushNotice('info', t('autoClaimCancelledNotice', { name: next.name }));
              } else {
                // 不重试，或次数已用尽：必须给一条带「手动验证」按钮的提示，
                // 否则账号会被上限静默跳过，用户既看不到原因也没有入口。
                autoClaimPushNotice('bad', t('autoClaimFailed', { name: next.name, message: message }), {
                  label: t('autoClaimManual'),
                  accountId: next.accountId,
                  accountName: next.name
                });
              }
            }
            void reload();
          }, function () {
            if (!aliveRef.current) return;
            if (captchaSlot.holder !== 'auto') return;
            finishAttempt();
            autoClaimPushNotice('bad', t('autoClaimFailed', { name: next.name, message: t('checkinVerifyFailed') }), {
              label: t('autoClaimManual'),
              accountId: next.accountId,
              accountName: next.name
            });
            void reload();
          });
        }, [status, pending, slotTick]);

        var tree = null;
        // 手动弹层优先：可见兜底打开时绝不能再挂自动 dialog，两个阿里云 SDK 单例不能并存。
        if (pending !== undefined && manual === undefined) {
          tree = h(CaptchaDialog, {
            key: pending.accountId,
            t: t,
            accountId: pending.accountId,
            accountName: pending.accountName,
            points: pending.points,
            invisible: true,
            onClose: function (message) {
              var current = pendingRef.current;
              finishAttempt(false);
              pendingRef.current = undefined;
              setPending(undefined);
              // 已经领取成功（提示已发过）的账号不再报失败。
              if (current !== undefined && current !== null && claimedRef.current === current.accountId) {
                void reload();
                return;
              }
              // 注意 `message === ''` 也算一次失败：CaptchaDialog 在用户主动关闭/取消时
              // 会回调 onClose('')（见其 onCancel 与 SDK 的 userDismiss 分支）。此前这个
              // 分支被 `message !== ''` 挡掉，账号既不重试也不提示也不给手动入口，
              // 而 done 里还留着它 —— 结果就是「静默跳过」，正是本次要修的那类失效。
              if (current !== undefined && current !== null) {
                var closeMessage = typeof message === 'string' && message !== ''
                  ? message
                  : t('autoClaimCancelled');
                // 自动路径失败后直接打开可见弹层。
                //
                // 2026-12-19 实测：阿里云验证码会校验弹窗是否真的呈现在可见视口里，
                // 任何「静默/离屏/无头」的尝试都被判 captcha_invalid（同一份 SDK、
                // 同一个浏览器，只是位置不同：默认位置成功，left:-10000px 失败）。
                // 也就是说自动补领本来就不可能稳定成功，只剩两条路：用户自己拖滑块，
                // 或干脆不领。与其留一条没人看的提示，不如把弹层直接摆到用户面前。
                var failureId = autoClaimPushNotice('bad', t('autoClaimFailed', { name: current.accountName, message: closeMessage }), {
                  label: t('autoClaimManual'),
                  accountId: current.accountId,
                  accountName: current.accountName
                });
                // 这里**不再**自增尝试计数：这已经是同一轮尝试的结局（发起时已经计过
                // 一次）。再计一次会让「每天 N 轮」实际只剩 N/2 轮，与上限语义不符。
                //
                // 可见弹层真的打开后再收掉上面那条失败提示：否则用户同时看到
                // 「自动领取失败」和弹层，关掉弹层后旧提示还赖在栈里，与新提示叠加。
                openManual(current.accountId, current.accountName, true, function () {
                  if (failureId !== undefined) autoClaimDismiss(failureId);
                });
              }
              void reload();
            },
            // 领取结果一到就落账并提示：不能等到 60ms 后的 onSuccess，那段时间里被抢占
            // 会让一次已经成功的领取既没有提示、又被当成未处理。
            onClaimed: function (result) {
              var current = pendingRef.current;
              if (current === undefined || current === null) return;
              claimedRef.current = current.accountId;
              if (tryingRef.current !== undefined) {
                autoClaimDismiss(tryingRef.current);
                tryingRef.current = undefined;
              }
              if (result !== undefined && result !== null && result.outcome === 'already') {
                autoClaimPushNotice('ok', t('autoClaimAlready', { name: current.accountName }));
                return;
              }
              var granted = result !== undefined && result !== null && typeof result.grantedPoints === 'number'
                ? credits(result.grantedPoints)
                : '—';
              autoClaimPushNotice('ok', t('autoClaimSucceeded', { name: current.accountName, points: granted }));
            },
            onSuccess: function () {
              finishAttempt(false);
              pendingRef.current = undefined;
              setPending(undefined);
              void reload();
            }
          });
        }

        if (notices.length === 0 && manual === undefined) return tree;
        var stack = h(
          'div',
          { className: 'dsr-toast-stack' },
          notices.map(function (item) {
            return h(
              'div',
              {
                key: String(item.id),
                className: 'dsr-toast',
                'data-tone': item.tone,
                role: item.tone === 'bad' ? 'alert' : 'status'
              },
              h('span', { className: 'dsr-toast-text' }, item.text),
              item.action === undefined
                ? null
                : h(Button, {
                    onClick: function () {
                      // 先不 dismiss：等 openManual 真的把弹层打开再收掉这条提示。
                      // 否则弹层没打开（prepare 失败）时，用户刚点的按钮连带提示一起消失，
                      // 只剩一条无按钮的说明，体验上像「点了没反应」。
                      // 用当前运行器的 openManual：模块级 notice 可能来自上一代实例，
                      // 存闭包会让按钮点到已卸载组件上（setState 失效，弹层永远不出来）。
                      openManual(item.action.accountId, item.action.accountName, false, function () {
                        autoClaimDismiss(item.id);
                      });
                    }
                  }, item.action.label),
              h(Button, {
                onClick: function () {
                  autoClaimDismiss(item.id);
                }
              }, t('dismiss'))
            );
          })
        );
        var pieces = notices.length === 0 ? [] : [stack];
        if (manual !== undefined) {
          // 失败兜底：可见验证码弹层。包一层 z-index 更高的定位容器，它才能盖住设置页
          // 弹层（z-index:1000）；组件自己的 backdrop 在这个层叠上下文里再排。
          pieces.push(h(
            'div',
            { key: 'manual', style: { position: 'fixed', inset: 0, zIndex: 1100 } },
            h(CaptchaDialog, {
              key: manual.accountId,
              t: t,
              accountId: manual.accountId,
              accountName: manual.accountName,
              points: manual.points,
              onClose: function (message) {
                setManual(undefined);
                if (typeof message === 'string' && message !== '') {
                  autoClaimPushNotice('bad', t('autoClaimFailed', { name: manual.accountName, message: message }));
                }
                void reload();
              },
              onSuccess: function (result) {
                setManual(undefined);
                var granted = result !== undefined && result !== null && typeof result.grantedPoints === 'number'
                  ? credits(result.grantedPoints)
                  : '—';
                autoClaimPushNotice('ok', t('autoClaimSucceeded', { name: manual.accountName, points: granted }));
                void reload();
              }
            })
          ));
        }
        // 提示与手动弹层都传送到 body：shell.overlay 有 z-index:20 的层叠上下文，
        // 留在里面会被设置页弹层盖住。portal 不可用时退回原地渲染。
        var floating = pieces.length === 1 ? pieces[0] : h(React.Fragment, null, pieces);
        if (typeof document !== 'undefined' && ReactDOM !== undefined && typeof ReactDOM.createPortal === 'function') {
          try {
            floating = ReactDOM.createPortal(floating, document.body);
          } catch (portalError) {
            floating = pieces.length === 1 ? pieces[0] : h(React.Fragment, null, pieces);
          }
        }
        return tree === null ? floating : h(React.Fragment, null, tree, floating);
      }

      /**
       * 发一个白名单动作。
       *
       * 请求体就是契约 §一 的形状 `{action, ...其余字段}`；失败不抛给组件，统一转成
       * `{ok:false, error}` 让调用方决定怎么显示。`options.signal` 供登录轮询在卸载时
       * 掐断在途请求。
       */
      function act(action, body, options) {
        // 动作可能跨代返回：信封写快照时必须核对发起时的代号，不能只看「现在没停用」。
        var actLifecycle = lifecycle;
        var payload = { action: action };
        if (body !== undefined && body !== null && typeof body === 'object') {
          Object.keys(body).forEach(function (key) {
            payload[key] = body[key];
          });
        }
        var init = {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(payload)
        };
        if (options !== undefined && options !== null && options.signal !== undefined) init.signal = options.signal;
        return fetch(ACTION_PATH, init)
          .then(function (response) {
            return response.json().then(
              function (result) {
                if (result !== null && typeof result === 'object') return result;
                return { ok: response.ok };
              },
              function () {
                return { ok: false, error: { code: 'upstream-error', message: 'HTTP ' + response.status } };
              }
            );
          })
          .then(function (result) {
            // 动作返回的信封里可能直接带整份 `status` 或新的 `login`：就地铺进快照，
            // 界面立刻反映结果，不必等下一次轮询。
            // `ok:false` 也要铺：登录类动作失败时回的是「已过期的 login 视图」，
            // 丢掉它界面会一直停在旧相位上。
            if (result !== undefined && result !== null) {
              if (!applyStatus(result.status, actLifecycle)) applyLogin(result.login, actLifecycle);
            }
            return result;
          })
          .catch(function (error) {
            return {
              ok: false,
              error: { code: 'network-error', message: error === undefined || error === null ? '' : String(error.message || error) }
            };
          });
      }

      /** 一句说明文字；`tone="warn"` 用于「这条是产品事实」的提示。 */
      function Note(props) {
        return h('p', { className: props.tone === 'warn' ? 'dsr-warn' : 'dsr-hint' }, props.children);
      }

      /** 小标题卡片；`actions` 是标题右侧的按钮组。 */
      function Card(props) {
        return h(
          'div',
          { className: 'dsr-card' },
          props.title === undefined
            ? null
            : h(
                'div',
                { className: 'dsr-toolbar' },
                h('h3', { className: 'dsr-card-title' }, props.title),
                h('span', { style: { flex: '1 1 auto' } }),
                props.actions === undefined ? null : props.actions
              ),
          props.children
        );
      }

      /** 一行「标签 / 值」，值可以是任意节点。 */
      function Kv(props) {
        return h(
          React.Fragment,
          null,
          h('span', { className: 'dsr-k' }, props.label),
          h('span', { className: 'dsr-v' }, props.children === undefined ? '—' : props.children)
        );
      }

      /** 工具条按钮；`tone` 只影响观感，不改变行为。 */
      function Button(props) {
        return h(
          'button',
          {
            type: 'button',
            className: 'dsr-btn',
            'data-tone': props.tone,
            title: props.title,
            disabled: props.disabled === true,
            onClick: props.onClick
          },
          props.children
        );
      }

      /** 徽标：紧跟在名字后面，不参与右对齐（右对齐会让它看起来属于下一列）。 */
      function Badge(props) {
        return h('span', { className: 'dsr-badge' }, props.children);
      }

      /** 忙碌标记：只在真的在请求时出现，避免页面无端跳动。 */
      function Spinner() {
        return h('span', { className: 'dsr-spinner', 'aria-hidden': true });
      }

      /**
       * 阿里云验证码弹层：点「开始验证」触发弹窗，验证通过后立刻调 checkin-claim 领取。
       *
       * 与桌面端 1.3.0 同一条时序：prepare（父组件先做）→ initAliyunCaptcha →
       * captchaVerifyCallback(value) → checkin-claim。SDK 的容器与隐藏触发按钮在
       * effect 里手动挂到 host 上，避免 React 重渲染时把 SDK 塞进来的 DOM 抹掉。
       */
      function CaptchaDialog(props) {
        var t = props.t;
        var accountId = props.accountId;
        var points = props.points;
        // 手动弹层优先占用验证码 SDK：挂载时抢占自动尝试，卸载时交还槽位。
        // 自动模式没有可见 UI，由自动运行器自己直接驱动。
        var invisible = props.invisible === true;
        var idsState = React.useState(function () {
          captchaCounter += 1;
          return {
            container: 'dsr-claim-captcha-' + String(captchaCounter),
            trigger: 'dsr-claim-captcha-trigger-' + String(captchaCounter)
          };
        });
        var ids = idsState[0];
        var hostRef = React.useRef(null);
        var instanceRef = React.useRef(undefined);
        var aliveRef = React.useRef(true);
        var settledRef = React.useRef(false);
        var submitRef = React.useRef(undefined);
        var timeoutRef = React.useRef(undefined);
        // 不可见自动尝试被手动弹层抢占后，SDK 的异步回调（验证码回调/初始化）一律作废。
        // 用 ref 而不是 effect 局部变量：submitRef 在 effect 外定义，闭包看不到局部变量。
        var tornDownRef = React.useRef(false);
        // 在途 claim 请求：抢占/卸载时必须掐断，晚到的响应不能再写状态或弹通知。
        var claimAbortRef = React.useRef(undefined);
        var phaseState = React.useState('loading');
        var phase = phaseState[0];
        var setPhase = phaseState[1];
        var errorState = React.useState('');
        var error = errorState[0];
        var setError = errorState[1];

        // 父组件每次渲染都换函数，这里用 ref 保存最新版，SDK 回调只读它。
        submitRef.current = function (value) {
          if (settledRef.current) return Promise.resolve({ captchaResult: false, bizResult: false });
          if (typeof value !== 'string' || value === '') {
            setError(t('checkinVerifyDenied'));
            return Promise.resolve({ captchaResult: false, bizResult: false });
          }
          setPhase('claiming');
          setError('');
          // 进入 claim 后验证阶段已经结束：停掉不可见模式的兜底超时，
          // 否则网络慢时会把一次真实在途的领取误报成「验证超时」。
          if (timeoutRef.current !== undefined) {
            window.clearTimeout(timeoutRef.current);
            timeoutRef.current = undefined;
          }
          var controller = typeof AbortController === 'function' ? new AbortController() : undefined;
          claimAbortRef.current = controller;
          return act(
            'checkin-claim',
            { accountId: accountId, captchaParam: value },
            controller === undefined ? undefined : { signal: controller.signal }
          ).then(function (response) {
            // 弹层已被手动抢占/卸载，或这次尝试已收尾：晚到的响应绝不能再写状态，
            // 否则会重复弹通知，甚至拿旧凭证的结果覆盖手动弹层。
            if (!aliveRef.current || tornDownRef.current || settledRef.current) {
              return { captchaResult: false, bizResult: false };
            }
            claimAbortRef.current = undefined;
            var result = response === undefined || response === null ? undefined : response.result;
            if (
              response !== undefined && response !== null && response.ok === true
              && result !== undefined && result !== null
            ) {
              settledRef.current = true;
              if (timeoutRef.current !== undefined) {
                window.clearTimeout(timeoutRef.current);
                timeoutRef.current = undefined;
              }
              setPhase('done');
              // 结果先同步交给父组件落账（提示/幂等记录），卸载仍留到下一拍。
              if (typeof props.onClaimed === 'function') {
                try {
                  props.onClaimed(result);
                } catch (claimedError) {
                  void claimedError;
                }
              }
              // 先把结果回给 SDK（让它自己收掉弹窗），下一拍再卸载本组件，
              // 否则 SDK 可能对着已销毁的实例收尾而报错。
              window.setTimeout(function () {
                if (aliveRef.current && !tornDownRef.current) props.onSuccess(result);
              }, 60);
              return { captchaResult: true, bizResult: true };
            }
            var message = result !== undefined && result !== null && typeof result.message === 'string' && result.message !== ''
              ? result.message
              : errorText(t, response === undefined || response === null ? undefined : response.error);
            // 凭证过期/处理中：这轮验证没法继续，关掉弹层并提示重新点「领取积分」。
            if (result !== undefined && result !== null && result.retry === 'prepare') {
              settledRef.current = true;
              if (timeoutRef.current !== undefined) {
                window.clearTimeout(timeoutRef.current);
                timeoutRef.current = undefined;
              }
              props.onClose(message);
              // 让 SDK 重新初始化，关闭这次验证会话；弹层随后由父组件卸载。
              return { captchaResult: false, bizResult: false };
            }
            // 不可见模式没有可交互的弹层：任何失败都直接收掉这次尝试，由全局提示告诉用户。
            if (invisible) {
              settledRef.current = true;
              if (timeoutRef.current !== undefined) {
                window.clearTimeout(timeoutRef.current);
                timeoutRef.current = undefined;
              }
              props.onClose(message);
              return { captchaResult: false, bizResult: false };
            }
            // 验证码不可用是平台侧故障，不是用户答错：给出单独文案。
            var unavailable = result !== undefined && result !== null && result.code === 'captcha-unavailable';
            setError(unavailable ? t('checkinVerifyUnavailable') : message);
            setPhase('ready');
            // 业务失败（不是验证码本身失败）时按桌面端的做法回 captchaResult=true、
            // bizResult=false：SDK 会调 onBizResultCallback(false) 并重新初始化，
            // 而不是弹「网络不给力」误导用户。
            return { captchaResult: true, bizResult: false };
          }, function () {
            if (!aliveRef.current || tornDownRef.current || settledRef.current) {
              return Promise.resolve({ captchaResult: false, bizResult: false });
            }
            if (invisible) {
              if (settledRef.current) return Promise.resolve({ captchaResult: false, bizResult: false });
              settledRef.current = true;
              if (timeoutRef.current !== undefined) {
                window.clearTimeout(timeoutRef.current);
                timeoutRef.current = undefined;
              }
              props.onClose(t('checkinVerifyFailed'));
              return Promise.resolve({ captchaResult: false, bizResult: false });
            }
            setError(t('checkinVerifyFailed'));
            setPhase('ready');
            return { captchaResult: false, bizResult: false };
          });
        };

        React.useEffect(function () {
          aliveRef.current = true;
          settledRef.current = false;
          if (!invisible) captchaAcquireManual();
          if (invisible) {
            // 自动尝试期间把 SDK 的弹窗/遮罩视觉隐藏起来：SDK 的 TRACELESS 验证
            // 不需要人操作，滑块才需要。class 只影响本插件这一轮自动尝试。
            try {
              document.documentElement.classList.add('dsr-captcha-invisible');
            } catch (maskError) {
              void maskError;
            }
          }
          var host = hostRef.current;
          if (host === null || host === undefined) {
            setError(t('checkinVerifyFailed'));
            setPhase('error');
            return undefined;
          }
          var container = document.createElement('div');
          container.id = ids.container;
          var trigger = document.createElement('button');
          trigger.type = 'button';
          trigger.id = ids.trigger;
          trigger.hidden = true;
          host.appendChild(container);
          host.appendChild(trigger);
          var initTimer;
          var tornDown = false;
          // 手动弹层抢占时要在同一帧里同步拆掉自动实例（不能等 React 卸载），
          // 否则手动刚初始化的 SDK 单例会被自动这边稍后的 cleanup 销毁。
          if (invisible) {
            captchaSlot.teardown = function () {
              if (tornDown) return;
              tornDown = true;
              tornDownRef.current = true;
              // 抢占后这次尝试作废：停掉兜底超时，避免稍后弹出一条不属于当前状态的通知。
              settledRef.current = true;
              if (claimAbortRef.current !== undefined) {
                try {
                  claimAbortRef.current.abort();
                } catch (abortError) {
                  void abortError;
                }
                claimAbortRef.current = undefined;
              }
              if (timeoutRef.current !== undefined) {
                window.clearTimeout(timeoutRef.current);
                timeoutRef.current = undefined;
              }
              if (initTimer !== undefined) {
                window.clearTimeout(initTimer);
                initTimer = undefined;
              }
              destroyCaptchaInstance(instanceRef.current);
              instanceRef.current = undefined;
              try {
                var autoPopup = document.getElementById('aliyunCaptcha-window-popup');
                if (autoPopup !== null && typeof autoPopup.remove === 'function') autoPopup.remove();
                var autoMask = document.getElementById('aliyunCaptcha-mask');
                if (autoMask !== null && typeof autoMask.remove === 'function') autoMask.remove();
              } catch (teardownError) {
                void teardownError;
              }
            };
          }
          // 不可见模式的兜底超时：SDK 的 TRACELESS 几秒内就该有结果；
          // 网络慢时也要留足余量，45 秒后才收手并如实报超时。
          if (invisible) {
            timeoutRef.current = window.setTimeout(function () {
              if (!aliveRef.current || settledRef.current) return;
              settledRef.current = true;
              timeoutRef.current = undefined;
              props.onClose(t('autoClaimTimeout'));
            }, 45000);
          }
          function fail(key) {
            if (!aliveRef.current) return;
            if (invisible) {
              if (settledRef.current) return;
              settledRef.current = true;
              if (timeoutRef.current !== undefined) {
                window.clearTimeout(timeoutRef.current);
                timeoutRef.current = undefined;
              }
              props.onClose(t(key));
              return;
            }
            setError(t(key));
            setPhase('error');
          }
          loadCaptchaSdk().then(function (initAliyunCaptcha) {
            if (!aliveRef.current || tornDown) return;
            try {
              var pending = initAliyunCaptcha({
                SceneId: CAPTCHA_SCENE_ID,
                prefix: CAPTCHA_PREFIX,
                mode: 'popup',
                element: '#' + ids.container,
                button: '#' + ids.trigger,
                language: captchaLanguage(),
                slideStyle: { width: 320, height: 40 },
                rem: Math.max(0.1, Math.min(1, (window.innerWidth - 32) / 320)),
                getInstance: function (instance) {
                  if (!aliveRef.current || tornDown) { destroyCaptchaInstance(instance); return; }
                  instanceRef.current = instance;
                  if (initTimer !== undefined) {
                    window.clearTimeout(initTimer);
                    initTimer = undefined;
                  }
                  setPhase(function (previous) { return previous === 'loading' ? 'ready' : previous; });
                },
                captchaVerifyCallback: function (value) {
                  return submitRef.current === undefined
                    ? Promise.resolve({ captchaResult: false, bizResult: false })
                    : submitRef.current(value);
                },
                onBizResultCallback: function () {
                  // 领取结果由 captchaVerifyCallback 的 Promise 负责展示，这里不重复处理。
                },
                onError: function () { fail('checkinVerifyUnavailable'); },
                onClose: function (reason) {
                  if (!aliveRef.current || settledRef.current) return;
                  if (reason === undefined || reason === 'userDismiss') {
                    settledRef.current = true;
                    if (invisible) {
                      if (timeoutRef.current !== undefined) {
                        window.clearTimeout(timeoutRef.current);
                        timeoutRef.current = undefined;
                      }
                      // 不可见模式没有用户能点关闭：SDK 报 userDismiss 只能是验证失败/异常收尾。
                      props.onClose(t('checkinVerifyFailed'));
                    } else {
                      props.onClose('');
                    }
                    return;
                  }
                  // 其它关闭原因（验证完成后的 SDK 收尾等）不打断领取流程；
                  // 真没结果时由兜底超时收手。
                }
              });
              if (pending !== undefined && pending !== null && typeof pending.catch === 'function') {
                pending.catch(function () { fail('checkinVerifyUnavailable'); });
              }
              initTimer = window.setTimeout(function () {
                if (aliveRef.current && instanceRef.current === undefined) fail('checkinVerifyFailed');
              }, 15000);
            } catch (failure) {
              void failure;
              fail('checkinVerifyUnavailable');
            }
          }, function () {
            fail('checkinVerifyFailed');
          });

          return function () {
            aliveRef.current = false;
            tornDownRef.current = true;
            if (claimAbortRef.current !== undefined) {
              try {
                claimAbortRef.current.abort();
              } catch (abortError) {
                void abortError;
              }
              claimAbortRef.current = undefined;
            }
            if (invisible && captchaSlot.holder === 'auto') captchaSlot.teardown = undefined;
            if (initTimer !== undefined) window.clearTimeout(initTimer);
            if (!tornDown) {
              destroyCaptchaInstance(instanceRef.current);
              instanceRef.current = undefined;
              // SDK 的弹窗与遮罩挂在 body 上，实例销毁后若还残留就手动收掉。
              try {
                var popup = document.getElementById('aliyunCaptcha-window-popup');
                if (popup !== null && typeof popup.remove === 'function') popup.remove();
                var mask = document.getElementById('aliyunCaptcha-mask');
                if (mask !== null && typeof mask.remove === 'function') mask.remove();
              } catch (cleanupError) {
                void cleanupError;
              }
            }
            if (host !== null && host !== undefined) host.replaceChildren();
            if (timeoutRef.current !== undefined) {
              window.clearTimeout(timeoutRef.current);
              timeoutRef.current = undefined;
            }
            if (invisible) {
              try {
                document.documentElement.classList.remove('dsr-captcha-invisible');
              } catch (unmaskError) {
                void unmaskError;
              }
            }
            // 自动模式在这里交还验证码槽位：实例已销毁，手动弹层可以安全初始化。
            if (!invisible) captchaReleaseManual();
            else captchaRelease('auto');
          };
        }, []);

        function onStart() {
          if (phase !== 'ready') return;
          var trigger = document.getElementById(ids.trigger);
          var instance = instanceRef.current;
          if (trigger === null && (instance === undefined || instance === null)) {
            if (invisible) {
              settledRef.current = true;
              if (timeoutRef.current !== undefined) {
                window.clearTimeout(timeoutRef.current);
                timeoutRef.current = undefined;
              }
              props.onClose(t('checkinVerifyFailed'));
              return;
            }
            setError(t('checkinVerifyFailed'));
            setPhase('error');
            return;
          }
          setError('');
          setPhase('verifying');
          // 与桌面端一致：点隐藏触发按钮（SDK 在 popup 模式下把弹窗绑在它的 onclick 上）。
          // 按钮不在时才退回实例的 show()。
          if (trigger !== null) {
            trigger.click();
            return;
          }
          if (instance !== undefined && instance !== null && typeof instance.show === 'function') {
            try {
              instance.show();
              return;
            } catch (showError) {
              void showError;
            }
          }
          if (invisible) {
            settledRef.current = true;
            if (timeoutRef.current !== undefined) {
              window.clearTimeout(timeoutRef.current);
              timeoutRef.current = undefined;
            }
            props.onClose(t('checkinVerifyFailed'));
            return;
          }
          setError(t('checkinVerifyFailed'));
          setPhase('error');
        }

        function onCancel() {
          if (phase === 'claiming' || phase === 'done') return;
          settledRef.current = true;
          props.onClose('');
        }

        // 不可见模式：SDK 就绪（phase=ready）后自动点隐藏触发按钮，不需要用户操作。
        React.useEffect(function () {
          if (!invisible || phase !== 'ready') return undefined;
          var timer = window.setTimeout(function () {
            if (aliveRef.current && !settledRef.current) onStart();
          }, 400);
          return function () { window.clearTimeout(timer); };
        }, [invisible, phase]);

        var message;
        if (phase === 'loading') message = t('checkinVerifyLoading');
        else if (phase === 'verifying') message = t('checkinVerifyRunning');
        else if (phase === 'claiming') message = t('checkinVerifySubmitting', { points: credits(points) });
        else if (phase === 'error') message = error !== '' ? error : t('checkinVerifyFailed');
        else if (phase === 'ready') message = error !== '' ? error : t('checkinVerifyHint');
        else message = t('checkinVerifyRunning');

        if (invisible) {
          // 自动尝试不渲染可见弹层：只留 SDK 需要的宿主与隐藏触发按钮。
          return h('div', {
            ref: hostRef,
            'aria-hidden': true,
            style: { position: 'fixed', left: '-9999px', top: '0', width: '1px', height: '1px', overflow: 'hidden' }
          });
        }

        return h(
          'div',
          {
            className: 'dsr-modal-backdrop',
            role: 'dialog',
            'aria-modal': true,
            'aria-label': t('checkinVerifyTitle')
          },
          h(
            'div',
            { className: 'dsr-modal' },
            h('h3', { className: 'dsr-modal-title' }, t('checkinVerifyTitle')),
            h(
              'p',
              { className: 'dsr-modal-msg' },
              props.accountName + ' · ' + t('checkinVerifyPoints', { points: credits(points) })
            ),
            h(
              'p',
              { className: error !== '' || phase === 'error' ? 'dsr-modal-msg dsr-bad' : 'dsr-modal-msg', role: 'status' },
              message
            ),
            h('div', { ref: hostRef }),
            h(
              'div',
              { className: 'dsr-modal-actions' },
              phase === 'ready'
                ? h(Button, { tone: 'primary', onClick: onStart }, t('checkinVerifyStart'))
                : null,
              h(Button, { disabled: phase === 'claiming' || phase === 'done', onClick: onCancel }, t('checkinVerifyCancel'))
            )
          )
        );
      }
      /**
       * 账号池 tab：逐账号一行，勾选进池、单选当前、行尾测试与删除。
       *
       * 写操作一律「先发动作、再由动作返回的 status 覆盖快照」，不做乐观更新：
       * 宿主是唯一真相，猜错了会让用户以为切换成功。
       */
      function AccountsTab(props) {
        var t = props.t;
        var status = props.status;
        var busy = props.busy;
        var perform = props.perform;
        var accounts = status !== undefined && Array.isArray(status.accounts) ? status.accounts : undefined;
        var pool = status === undefined ? undefined : status.pool;
        var memberIds = pool !== undefined && Array.isArray(pool.memberIds) ? pool.memberIds : [];
        var poolEnabled = pool !== undefined && pool.enabled === true;
        var autoCheckin =
          status !== undefined && status.state !== undefined && status.state.autoCheckin === true;
        var importState = React.useState(false);
        var importOpen = importState[0];
        var setImportOpen = importState[1];
        var importTextState = React.useState('');
        var importText = importTextState[0];
        var setImportText = importTextState[1];
        var exportTextState = React.useState('');
        var exportText = exportTextState[0];
        var setExportText = exportTextState[1];
        // 完整导出（含令牌）落在宿主磁盘上，页面只拿到这个路径。
        var exportPathState = React.useState('');
        var exportPath = exportPathState[0];
        var setExportPath = exportPathState[1];
        // 最近一次签到/领取的逐账号结果（含失败原因）；只留界面本地，不进状态文档。
        var reportState = React.useState([]);
        var report = reportState[0];
        var setReport = reportState[1];
        // 待验证码的账号：prepare 成功后打开弹层，验证通过后由弹层回调完成 claim。
        var pendingState = React.useState(undefined);
        var pending = pendingState[0];
        var setPending = pendingState[1];
        // 弹层回调与队列在同一次渲染里读到的 `pending` 是旧值，守卫要用 ref。
        var pendingRef = React.useRef(undefined);
        pendingRef.current = pending;
        // prepare 请求在途标记：props.busy 是上一次渲染的值，挡不住同一帧里的重入。
        var preparingRef = React.useRef(false);
        // 批量签到里需要验证的账号队列：逐个走 prepare → 验证码 → claim。
        var queueRef = React.useRef([]);

        /** 把一条结果并入报告：同账号覆盖，始终保留最近一次。 */
        function mergeReport(result) {
          if (result === undefined || result === null || typeof result !== 'object') return;
          setReport(function (previous) {
            var next = previous.filter(function (item) { return item.accountId !== result.accountId; });
            next.push(result);
            return next;
          });
        }

        /** 与执行动作配合的包装：先用已有 busy 锁，结束后把结果并入报告。 */
        function claimPrepare(account) {
          if (preparingRef.current || pendingRef.current !== undefined) return;
          preparingRef.current = true;
          props.setBusy(true);
          void act('checkin-prepare', { accountId: account.id }).then(function (response) {
            preparingRef.current = false;
            props.setBusy(false);
            var result = response === undefined || response === null ? undefined : response.result;
            if (result === undefined || result === null) {
              mergeReport({ accountId: account.id, outcome: 'failed', message: errorText(t, response === undefined ? undefined : response.error) });
              pumpQueue();
              return;
            }
            if (result.outcome === 'ready') {
              var next = { accountId: account.id, accountName: accountLabel(t, account), points: result.points };
              pendingRef.current = next;
              setPending(next);
              return;
            }
            mergeReport(result);
            if (result.outcome === 'already') void loadStatus();
            pumpQueue();
          }, function () {
            preparingRef.current = false;
            props.setBusy(false);
            mergeReport({ accountId: account.id, outcome: 'failed', message: t('checkinVerifyFailed') });
            pumpQueue();
          });
        }

        /** 从队列里取下一个需要验证的账号继续；队列空了就停。 */
        function pumpQueue() {
          var nextId = queueRef.current.shift();
          if (nextId === undefined) return;
          var account = accountById(accounts, nextId);
          if (account === undefined) {
            pumpQueue();
            return;
          }
          claimPrepare(account);
        }

        function closeCaptcha(failureMessage) {
          var current = pendingRef.current;
          pendingRef.current = undefined;
          setPending(undefined);
          // 用户关掉弹层（或凭证过期）时不再自动弹下一个，避免无休止弹窗。
          queueRef.current = [];
          if (typeof failureMessage === 'string' && failureMessage !== '' && current !== undefined && current !== null) {
            mergeReport({ accountId: current.accountId, outcome: 'failed', message: failureMessage });
          }
        }

        /** 写池成员名单：整份替换，宿主不接受增量。 */
        function writeMembers(ids) {
          void perform('members', { ids: ids }, function () {
            return '';
          });
        }

        function toggleMember(id, nextOn) {
          var ids = memberIds.filter(function (item) {
            return item !== id;
          });
          if (nextOn) ids.push(id);
          writeMembers(ids);
        }

        function onExport() {
          var ids = memberIds.slice();
          if (ids.length === 0 && accounts !== undefined) {
            ids = accounts.map(function (account) {
              return account.id;
            });
          }
          if (ids.length === 0) {
            setExportText(t('exportEmpty'));
            return;
          }
          props.setBusy(true);
          void act('export-accounts', { accountIds: ids }).then(function (result) {
            props.setBusy(false);
            if (result === undefined || result.ok !== true) {
              setExportText(result === undefined ? '' : errorText(t, result.error));
              return;
            }
            setExportText(typeof result.text === 'string' ? result.text : '');
            setExportPath(typeof result.path === 'string' ? result.path : '');
          });
        }

        function onImport() {
          if (importText.trim() === '') {
            props.setNotice(t('importEmpty'));
            return;
          }
          props.setBusy(true);
          void act('import-accounts', { text: importText }).then(function (result) {
            props.setBusy(false);
            if (result === undefined || result.ok !== true) {
              props.setNotice(result === undefined ? t('reasonUnknown') : errorText(t, result.error));
              return;
            }
            setImportText('');
            setImportOpen(false);
            props.setNotice(t('importResult', {
              imported: credits(result.imported),
              skipped: credits(result.skipped)
            }));
            void loadStatus();
          });
        }

        function onCheckin() {
          if (pendingRef.current !== undefined) return;
          var ids = memberIds.length > 0
            ? memberIds.filter(function (id) {
                var account = accountById(accounts, id);
                return account === undefined || account.canCheckin !== false;
              })
            : (accounts === undefined
                ? []
                : accounts
                    .filter(function (account) {
                      return account.canCheckin !== false;
                    })
                    .map(function (account) {
                      return account.id;
                    }));
          if (ids.length === 0) {
            props.setNotice(t('checkinEmpty'));
            return;
          }
          void perform('checkin', { accountIds: ids }, function (result) {
            var results = result !== undefined && Array.isArray(result.results) ? result.results : undefined;
            if (results === undefined) return '';
            setReport(results);
            var ok = 0;
            var captcha = 0;
            var waiting = [];
            results.forEach(function (item) {
              if (item === null || typeof item !== 'object') return;
              if (item.outcome === 'claimed' || item.outcome === 'already') ok += 1;
              else if (item.outcome === 'captcha-required') {
                captcha += 1;
                waiting.push(item.accountId);
              }
            });
            // 批量签到：可领的账号逐个弹出验证码并领取，而不是只报「需验证」。
            queueRef.current = waiting;
            pumpQueue();
            if (captcha > 0) {
              return t('checkinCaptchaSummary', {
                total: credits(results.length),
                ok: credits(ok),
                captcha: credits(captcha),
                failed: credits(results.length - ok - captcha)
              });
            }
            return t('checkinSummary', {
              total: credits(results.length),
              ok: credits(ok),
              failed: credits(results.length - ok)
            });
          });
        }

        var head = h(
          'div',
          { className: 'dsr-toolbar' },
          h(Button, {
            disabled: busy,
            onClick: function () {
              void perform('refresh', { force: true }, function () {
                return '';
              });
            }
          }, t('refresh')),
          h(Button, { disabled: busy || status === undefined || pending !== undefined, onClick: onCheckin }, t('checkinAll')),
          h(Button, {
            disabled: busy,
            onClick: function () {
              props.onStartLogin('web');
            }
          }, t('webLogin')),
          h(Button, {
            disabled: busy,
            onClick: function () {
              props.onStartLogin('qr');
            }
          }, t('qrLogin')),
          h(Button, {
            disabled: busy || status === undefined,
            title: t('accountsHint'),
            onClick: function () {
              void perform('adopt-desktop', {}, function () {
                return '';
              });
            }
          }, t('adoptDesktop')),
          h(Button, { disabled: busy, onClick: function () { setImportOpen(!importOpen); } }, t('importTitle')),
          h(Button, { disabled: busy || status === undefined, onClick: onExport }, t('exportAccounts'))
        );

        var rows = [];
        if (accounts !== undefined) {
          accounts.forEach(function (account) {
            var isCurrent = account.id === status.currentAccountId;
            var isMember = memberIds.indexOf(account.id) >= 0;
            var creditsNode = account.credits === null || account.credits === undefined
              ? h('span', { className: 'dsr-muted' }, t('creditsUnknown'))
              : h(
                  'div',
                  { className: 'dsr-cell-main' },
                  h('span', { className: 'dsr-name' }, credits(account.credits.total)),
                  typeof account.credits.expiringSoon === 'number' && account.credits.expiringSoon > 0
                    ? h('span', { className: 'dsr-sub' }, t('creditsExpiring', {
                        amount: credits(account.credits.expiringSoon),
                        date: shortDate(account.credits.nearestExpiryMs)
                      }))
                    : null
                );
            var usableNode = h(
              'div',
              { className: 'dsr-cell-main' },
              h(
                'span',
                { className: account.usable === true ? 'dsr-name' : 'dsr-bad' },
                account.usable === true ? t('usable') : t('unusable')
              ),
              account.usable === true
                ? null
                : h('span', { className: 'dsr-sub' }, t(reasonKey(account.reason)))
            );
            rows.push(
              h(
                'tr',
                { key: account.id, 'data-current': String(isCurrent) },
                h(
                  'td',
                  null,
                  h(
                    'div',
                    { className: 'dsr-cell-main' },
                    h('span', { className: 'dsr-name' }, accountLabel(t, account)),
                    h(
                      'span',
                      { className: 'dsr-sub' },
                      typeof account.identity === 'string' && account.identity !== ''
                        ? account.identity
                        : account.id
                    )
                  )
                ),
                h(
                  'td',
                  null,
                  h('span', null, t(sourceKey(account.source))),
                  account.isDesktopSource === true ? h(Badge, null, t('sourceDesktop')) : null
                ),
                h('td', null, h('span', { className: 'dsr-sub' }, clock(account.expiresAtMs))),
                h('td', null, creditsNode),
                h('td', null, usableNode),
                h(
                  'td',
                  null,
                  h(
                    'label',
                    { className: 'dsr-check' },
                    h('input', {
                      type: 'checkbox',
                      checked: isMember,
                      disabled: busy,
                      onChange: function (event) {
                        toggleMember(account.id, event.target.checked);
                      }
                    })
                  )
                ),
                h(
                  'td',
                  null,
                  h('input', {
                    type: 'radio',
                    name: 'dsr-current-account',
                    checked: isCurrent,
                    disabled: busy,
                    title: accountLabel(t, account),
                    onChange: function () {
                      void perform('switch-account', { accountId: account.id }, function () {
                        return '';
                      });
                    }
                  })
                ),
                h(
                  'td',
                  null,
                  h(
                    'div',
                    { className: 'dsr-toolbar' },
                    account.canCheckin === false
                      ? null
                      : h(
                          Button,
                          {
                            disabled: busy || pending !== undefined,
                            title: t('checkinClaimTitle'),
                            onClick: function () {
                              claimPrepare(account);
                            }
                          },
                          t('checkinClaimButton')
                        ),
                    h(
                      Button,
                      {
                        disabled: busy,
                        title: t('testAccountTitle'),
                        onClick: function () {
                          void perform('test-account', { accountId: account.id }, function (result) {
                            var probe = result === undefined ? undefined : result.probe;
                            if (probe === undefined || probe === null) return '';
                            var label = t(probeKey(probe.outcome));
                            return typeof probe.message === 'string' && probe.message !== ''
                              ? label + '：' + probe.message
                              : label;
                          });
                        }
                      },
                      t('testAccount')
                    ),
                    h(
                      Button,
                      {
                        tone: 'danger',
                        disabled: busy,
                        title: t('deleteAccountTitle'),
                        onClick: function () {
                          if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
                            if (!window.confirm(t('confirmDelete', { label: accountLabel(t, account) }))) return;
                          }
                          void perform('remove-account', { accountId: account.id }, function () {
                            return '';
                          });
                        }
                      },
                      t('deleteAccount')
                    )
                  )
                )
              )
            );
          });
        }

        var table = h(
          'div',
          { className: 'dsr-scroll' },
          h(
            'table',
            { className: 'dsr-table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', null, t('colAccount')),
                h('th', null, t('colSource')),
                h('th', null, t('colExpires')),
                h('th', null, t('colCredits')),
                h('th', null, t('colStatus')),
                h('th', null, t('colPool')),
                h('th', null, t('colCurrent')),
                h('th', null, t('colActions'))
              )
            ),
            h('tbody', null, rows)
          )
        );

        var effective = status === undefined ? undefined : accountById(accounts, status.effectiveAccountId);
        var failover = pool === undefined ? undefined : pool.lastFailover;

        return h(
          React.Fragment,
          null,
          h(Note, { tone: 'warn' }, t('accountsHint')),
          h(Card, { title: accounts === undefined ? undefined : t('poolMembers', { count: credits(memberIds.length) }), actions: head },
            h(
              'label',
              { className: 'dsr-check' },
              h('input', {
                type: 'checkbox',
                checked: poolEnabled,
                disabled: busy || status === undefined,
                onChange: function (event) {
                  void perform('settings', { patch: { accountPoolEnabled: event.target.checked } }, function () {
                    return '';
                  });
                }
              }),
              t('poolToggle')
            ),
            h(Note, null, t('poolHint')),
            h(
              'label',
              { className: 'dsr-check' },
              h('input', {
                type: 'checkbox',
                checked: autoCheckin,
                disabled: busy || status === undefined,
                onChange: function (event) {
                  void perform('settings', { patch: { autoCheckin: event.target.checked } }, function () {
                    return '';
                  });
                }
              }),
              t('autoCheckinToggle')
            ),
            h(Note, null, t('autoCheckinHint')),
            accounts === undefined || accounts.length === 0
              ? h('div', { className: 'dsr-empty' }, t('accountsEmpty'))
              : table,
            effective === undefined
              ? null
              : h(Note, null, t('effectiveLine', { label: accountLabel(t, effective) })),
            typeof status === 'object' && status !== undefined && typeof status.effectiveReason === 'string' && status.effectiveReason !== ''
              ? h(Note, null, t('effectiveReason', { reason: status.effectiveReason }))
              : null,
            failover === undefined || failover === null
              ? h(Note, null, t('lastFailoverNone'))
              : h(Note, null, t('lastFailoverLine', {
                  from: accountLabel(t, accountById(accounts, failover.fromId) || { label: String(failover.fromId) }),
                  to: accountLabel(t, accountById(accounts, failover.toId) || { label: String(failover.toId) }),
                  reason: typeof failover.reason === 'string' ? failover.reason : t('reasonUnknown')
                }))
          ),
          h(
            Card,
            { title: t('checkinReportTitle') },
            report.length === 0 && !(status !== undefined && status.checkin !== undefined && Array.isArray(status.checkin.results) && status.checkin.results.length > 0)
              ? h(Note, null, t('checkinReportEmpty'))
              : h(
                  'div',
                  null,
                  (report.length === 0 ? status.checkin.results : report).map(function (item) {
                    var account = accountById(accounts, item.accountId);
                    return h(
                      'div',
                      { className: 'dsr-report-row', key: item.accountId },
                      h('span', { className: 'dsr-report-name' }, accountLabel(t, account || { label: String(item.accountId) })),
                      item.outcome === 'captcha-required' ? h(Badge, null, t('checkinVerifyBadge')) : null,
                      h('span', { className: 'dsr-report-msg' }, checkinOutcomeText(t, item))
                    );
                  })
                )
          ),
          importOpen
            ? h(Card, { title: t('importTitle') },
                h(Note, null, t('importHint')),
                h('textarea', {
                  className: 'dsr-textarea',
                  placeholder: t('importPlaceholder'),
                  value: importText,
                  onChange: function (event) {
                    setImportText(event.target.value);
                  }
                }),
                h(
                  'div',
                  { className: 'dsr-toolbar' },
                  h(Button, { tone: 'primary', disabled: busy, onClick: onImport }, t('importSubmit')),
                  h(Button, { onClick: function () { setImportOpen(false); } }, t('cancel'))
                )
              )
            : null,
          exportText === ''
            ? null
            : h(Card, { title: t('exportTitle') },
                h(Note, null, t('exportHint')),
                exportPath === '' ? null : h('textarea', {
                  className: 'dsr-textarea',
                  readOnly: true,
                  value: exportPath,
                  'aria-label': t('exportPathLabel')
                }),
                h('textarea', { className: 'dsr-textarea', readOnly: true, value: exportText })
              ),
          pending === undefined
            ? null
            : h(CaptchaDialog, {
                t: t,
                accountId: pending.accountId,
                accountName: pending.accountName,
                points: pending.points,
                onClose: closeCaptcha,
                onSuccess: function (result) {
                  pendingRef.current = undefined;
                  setPending(undefined);
                  mergeReport(result);
                  void loadStatus();
                  pumpQueue();
                }
              })
        );
      }

      /**
       * 模型 tab：目录逐行勾选启用。
       *
       * `catalog.models[].enabled` 是宿主算好的「是否在禁用名单之外」，写回时发的是
       * 整份 `disabledModels` 名单（契约 §三 `settings` 的 patch 形状），不是增量开关。
       */
      function ModelsTab(props) {
        var t = props.t;
        var status = props.status;
        var busy = props.busy;
        var perform = props.perform;
        var catalog = status === undefined ? undefined : status.catalog;
        var models = catalog !== undefined && Array.isArray(catalog.models) ? catalog.models : undefined;
        // 隐藏模型开关的当前值：从状态里读，读不到按「关」处理（默认不展示未公开模型）。
        var showHidden =
          status !== undefined && typeof status === 'object' && status.state !== undefined
            ? status.state.showHiddenModels === true
            : false;
        // 手动勾选的思考档位：整份表写回。渲染优先读草稿，点击后界面立刻反映最新意图，
        // 不必等写回的往返（快照可能一帧滞后，让用户以为「点了没反应」）。
        var effortSelection = latestEffortSelection();
        /** 渲染与写入共用的最新档位表：草稿 → 最新快照 → 这份 props，三者同源。 */
        function latestEffortSelection() {
          if (effortDraftRef !== undefined) return effortDraftRef;
          return effortSelectionOf(snapshot !== undefined ? snapshot : status);
        }
        // 草稿是普通闭包变量，改它不会触发重渲染：用计数器把「即时反馈」真正落地。
        var effortTickState = React.useState(0);
        var setEffortTick = effortTickState[1];

        /** 把一个设置写回排进队列；前一次失败或超时都不阻断后一次。 */
        function enqueueSettings(task) {
          var queued = settingsWriteRef === undefined ? Promise.resolve() : settingsWriteRef;
          // 代号必须在**入队时**捕获：执行时可能已经停用并重新 apply，那时读到的
          // 是新代，旧任务会误以为自己属于新代而复活。
          var taskLifecycle = lifecycle;
          var write = queued
            .then(function () {
              // 停用或跨代后剩下的排队任务静默出队：不能再发请求，也不能写回快照。
              if (disposed || taskLifecycle !== lifecycle) return undefined;
              // 队列不能只靠「上一条一定会 settle」：一次永不返回的请求会让整页勾选
              // 永远卡住，busy 也一直为 true。给每条任务一个可中止的超时。
              // 降级路径：没有 AbortController 就中止不了请求，只能等它自己 settle
              // （现代浏览器都有；这里不假装做了超时保护）。
              var controller = typeof AbortController === 'function' ? new AbortController() : undefined;
              var timedOut = false;
              var timer = controller === undefined
                ? undefined
                : setTimeout(function () { timedOut = true; controller.abort(); }, SETTINGS_WRITE_TIMEOUT_MS);
              if (controller !== undefined) settingsControllers.add(controller);
              var running;
              try {
                running = task(controller === undefined ? undefined : controller.signal);
              } catch (error) {
                running = Promise.reject(error);
              }
              var settle = function (callback) {
                return function (value) {
                  if (timer !== undefined) clearTimeout(timer);
                  if (controller !== undefined) settingsControllers.delete(controller);
                  // abort 在 act 里只会变成 network-error（浏览器英文原文）：超时要给出
                  // 自己的一句话，否则用户会去排查网络，而真正原因是写回没有返回。
                  if (timedOut && !disposed && taskLifecycle === lifecycle) props.setNotice(t('settingsTimeout'));
                  return callback(value);
                };
              };
              return Promise.resolve(running).then(
                settle(function (value) { return value; }),
                settle(function (error) { throw error; })
              );
            })
            .catch(function (error) {
              // perform 已经把业务错误提示给用户；这里兜的是任务体自身的异常
              // （读快照、拼表时抛错），完全静默会让点击「毫无反应」。
              console.error('[dsh-connect-raccoon] 设置写回失败：', error);
              return undefined;
            });
          settingsWriteRef = write;
          return write;
        }

        /** 勾选/取消：重算禁用名单后整份写回。 */
        function toggle(id, nextOn) {
          void enqueueSettings(function (signal) {
            // 执行时再读快照：排队期间前一次写回已经把新状态铺回 snapshot。
            var rows =
              snapshot !== undefined && snapshot.catalog !== undefined && Array.isArray(snapshot.catalog.models)
                ? snapshot.catalog.models
                : models;
            if (rows === undefined) {
              props.setNotice(t('modelsEmpty'));
              return undefined;
            }
            var disabled = [];
            var enabledCount = 0;
            rows.forEach(function (model) {
              var on = model.id === id ? nextOn : model.enabled !== false;
              if (on) enabledCount += 1;
              else disabled.push(model.id);
            });
            // 当前列表只含可见模型：保留不在列表里的禁用项（例如没展开的 hidden 模型），
            // 否则整份写回等于把它们重新启用。
            var listed = new Set(rows.map(function (model) { return model.id; }));
            var previous =
              snapshot !== undefined && snapshot.state !== undefined && Array.isArray(snapshot.state.disabledModels)
                ? snapshot.state.disabledModels
                : [];
            previous.forEach(function (disabledId) {
              if (!listed.has(disabledId) && disabled.indexOf(disabledId) < 0) disabled.push(disabledId);
            });
            // 界面上最后一行也点不动了，这里再挡一次是因为快照可能比界面新。
            if (enabledCount === 0) {
              props.setNotice(t('modelsKeepOne'));
              return undefined;
            }
            return perform('settings', { patch: { disabledModels: disabled } }, function () {
              return '';
            }, signal === undefined ? undefined : { signal: signal });
          });
        }

        /**
         * 勾选/取消一个模型的某个思考档位。
         *
         * 与禁用名单一样整份写回：宿主只接受完整的表。不在当前列表里的条目必须保留
         * （例如没展开的隐藏模型），否则一次点击会把它们的选择悄悄抹掉。
         */
        function toggleEffort(id, level, nextOn) {
          if (id === '__proto__' || id === 'constructor' || id === 'prototype') return;
          var base = latestEffortSelection();
          var current = Array.isArray(base[id]) ? base[id] : [];
          var levels = EFFORT_LEVELS.filter(function (item) {
            return item === level ? nextOn : current.indexOf(item) >= 0;
          });
          var next = {};
          Object.keys(base).forEach(function (key) { next[key] = base[key]; });
          if (levels.length === 0) delete next[id];
          else next[id] = levels;
          effortDraftRef = next;
          setEffortTick(function (value) { return value + 1; });
          void enqueueSettings(function (signal) {
            return perform('settings', { patch: { effortLevelsByModel: next } }, function () {
              return '';
            }, signal === undefined ? undefined : { signal: signal });
          }).then(function () {
            // 只有最后一次写回完成时才清草稿：更早的完成不能把后来的勾选丢掉。
            if (effortDraftRef === next) {
              effortDraftRef = undefined;
              setEffortTick(function (value) { return value + 1; });
            }
          });
        }

        var body;
        if (models === undefined) {
          body = h('div', { className: 'dsr-empty' }, t('modelsEmpty'));
        } else if (models.length === 0) {
          body = h('div', { className: 'dsr-empty' }, t('modelsEmpty'));
        } else {
          var rows = models.map(function (model) {
            var k = contextK(model.contextWindow);
            return h(
              'tr',
              { key: model.id },
              h(
                'td',
                null,
                h(
                  'label',
                  { className: 'dsr-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: model.enabled !== false,
                    disabled: busy,
                    onChange: function (event) {
                      toggle(model.id, event.target.checked);
                    }
                  }),
                  h(
                    'span',
                    { className: 'dsr-cell-main' },
                    h(
                      'span',
                      { className: 'dsr-name' },
                      typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
                      model.vision === true ? h(Badge, null, t('modelVision')) : null,
                      model.reasoning === true ? h(Badge, null, t('modelReasoning')) : null,
                      // 未公开模型打个标记：用户能看出它和普通模型不是一回事，
                      // 免得哪天它消失时以为是自己操作错了。
                      model.hidden === true ? h(Badge, null, t('modelHidden')) : null
                    ),
                    typeof model.description === 'string' && model.description !== ''
                      ? h('span', { className: 'dsr-sub' }, model.description)
                      : h('span', { className: 'dsr-sub' }, model.id)
                  )
                )
              ),
              h(
                'td',
                null,
                typeof model.multiplier === 'string' && model.multiplier !== ''
                  ? model.multiplier
                  : h('span', { className: 'dsr-muted' }, t('modelNoMultiplier'))
              ),
              h(
                'td',
                null,
                typeof model.promo === 'string' && model.promo !== ''
                  ? h(Badge, null, model.promo)
                  : h('span', { className: 'dsr-muted' }, '—')
              ),
              h('td', null, k === undefined ? h('span', { className: 'dsr-muted' }, '—') : t('modelContext', { k: k })),
              h('td', null, effortCell(t, model, effortSelection, busy, toggleEffort))
            );
          });
          body = h(
            'div',
            { className: 'dsr-scroll' },
            h(
              'table',
              { className: 'dsr-table' },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  h('th', null, t('tabModels')),
                  h('th', null, t('colMultiplier')),
                  h('th', null, t('colPromo')),
                  h('th', null, t('colContext')),
                  h('th', null, t('colEffort'))
                )
              ),
              h('tbody', null, rows)
            )
          );
        }

        return h(
          React.Fragment,
          null,
          h(Note, null, t('modelsHint')),
          // 隐藏模型开关：上游标了 visible:false 但实测可用（且照常计费），
          // 默认不展示；需要试的人自己开，并看到「随时可能下线」的说明。
          h(
            'label',
            { className: 'dsr-check' },
            h('input', {
              type: 'checkbox',
              checked: showHidden === true,
              disabled: busy || status === undefined,
              onChange: function (event) {
                void perform('settings', { patch: { showHiddenModels: event.target.checked } }, function () {
                  return '';
                });
              }
            }),
            t('showHiddenToggle')
          ),
          h(Note, null, t('showHiddenHint')),
          h(Note, null, t('effortHint')),
          h(
            Card,
            {
              title: models === undefined ? t('tabModels') : t('modelsCount', { count: credits(models.length) }),
              actions: h(
                'div',
                { className: 'dsr-toolbar' },
                h(Button, {
                  disabled: busy,
                  onClick: function () {
                    void perform('refresh', { force: true }, function () {
                      return '';
                    });
                  }
                }, t('refresh'))
              )
            },
            catalog === undefined
              ? null
              : h(
                  'div',
                  { className: 'dsr-toolbar' },
                  h('span', { className: 'dsr-sub' }, t('modelsSourceLine', { source: t(catalogSourceKey(catalog.source)) })),
                  typeof catalog.fetchedAtMs === 'number'
                    ? h('span', { className: 'dsr-sub' }, t('modelsFetchedAt', { time: clock(catalog.fetchedAtMs) }))
                    : null
                ),
            catalog !== undefined && catalog.error !== null && catalog.error !== undefined
              ? h(Note, { tone: 'warn' }, t('catalogError', { message: errorText(t, catalog.error) }))
              : null,
            body
          )
        );
      }

      /**
       * 登录 tab：按 `login.phase` 渲染契约 §四 的八种状态。
       *
       * 只有 `running=true` 时才起 1000ms 的 `login-status` 轮询；`done` 之后必须再
       * `refresh` 一次，否则账号池还是登录前的快照。
       */
      function LoginTab(props) {
        var t = props.t;
        var status = props.status;
        var busy = props.busy;
        var login = status === undefined ? undefined : status.login;
        var phase = login === undefined || login === null ? 'idle' : login.phase;
        if (typeof phase !== 'string' || phase === '') phase = 'idle';
        var running = login !== undefined && login !== null && login.running === true;
        var kind = login === undefined || login === null ? undefined : login.kind;
        /** 上一次见到的相位；只在「刚变成 done」那一刻刷新账号池。 */
        var previousPhaseRef = React.useRef(phase);

        /**
         * `running` 期间每 1000ms 问一次相位。
         *
         * 依赖里放 `running` 与 `phase`：相位前进也要重挂定时器，否则 `exchanging`
         * 到 `done` 的那一步会漏掉，界面一直停在「正在换取」。卸载与相位变化都会
         * `abort`：晚到的响应不能写进已经翻篇的界面。
         */
        React.useEffect(function () {
          if (!running) return undefined;
          var controller = typeof AbortController === 'function' ? new AbortController() : undefined;
          var timer = setInterval(function () {
            if (controller !== undefined && controller.signal.aborted) return;
            void props.requestLoginStatus(controller === undefined ? undefined : controller.signal);
          }, LOGIN_POLL_MS);
          return function () {
            clearInterval(timer);
            if (controller !== undefined) {
              try {
                controller.abort();
              } catch (error) {
                void error;
              }
            }
          };
        }, [running, phase]);

        // 相位刚变成 done 时刷新一次状态；每 1000ms 都刷会把账号池打成请求风暴。
        React.useEffect(function () {
          var was = previousPhaseRef.current;
          previousPhaseRef.current = phase;
          if (phase !== 'done' || was === 'done') return;
          props.onLoggedIn();
        }, [phase]);

        var actions = h(
          'div',
          { className: 'dsr-toolbar' },
          running
            ? h(Button, {
                disabled: busy,
                onClick: function () {
                  void props.perform('cancel-login', {}, function () {
                    return '';
                  });
                }
              }, t('loginCancel'))
            : h(
                React.Fragment,
                null,
                h(Button, {
                  tone: 'primary',
                  disabled: busy,
                  onClick: function () {
                    props.onStartLogin('web');
                  }
                }, t('loginStartWeb')),
                h(Button, {
                  disabled: busy,
                  onClick: function () {
                    props.onStartLogin('qr');
                  }
                }, t('loginStartQr'))
              )
        );

        var phaseLine;
        if (phase === 'waiting') {
          phaseLine = h(
            'div',
            { className: 'dsr-phase' },
            h(Spinner),
            h('span', null, typeof login.message === 'string' && login.message !== '' ? login.message : t('loginPhaseWaiting'))
          );
        } else if (phase === 'exchanging') {
          phaseLine = h('div', { className: 'dsr-phase' }, h(Spinner), h('span', null, t('loginPhaseExchanging')));
        } else if (phase === 'validating') {
          phaseLine = h('div', { className: 'dsr-phase' }, h(Spinner), h('span', null, t('loginPhaseValidating')));
        } else if (phase === 'done') {
          var doneAccounts = status === undefined ? undefined : status.accounts;
          var doneAccount = accountById(doneAccounts, status === undefined ? undefined : status.currentAccountId);
          phaseLine = h(
            'div',
            { className: 'dsr-phase' },
            h('span', null, t('loginPhaseDone')),
            doneAccount === undefined ? null : h('span', { className: 'dsr-sub' }, t('loginDoneAccount', { label: accountLabel(t, doneAccount) }))
          );
        } else if (phase === 'expired') {
          phaseLine = h('div', { className: 'dsr-phase' }, h('span', { className: 'dsr-bad' }, t('loginPhaseExpired')));
        } else if (phase === 'cancelled') {
          phaseLine = h('div', { className: 'dsr-phase' }, h('span', { className: 'dsr-muted' }, t('loginPhaseCancelled')));
        } else if (phase === 'error') {
          var err = login === undefined ? undefined : login.error;
          phaseLine = h(
            'div',
            { className: 'dsr-phase' },
            h('span', { className: 'dsr-bad' }, t('loginPhaseError')),
            h('span', null, err === undefined || err === null ? '—' : errorText(t, err))
          );
        } else {
          phaseLine = h('div', { className: 'dsr-phase' }, h('span', { className: 'dsr-muted' }, t('loginPhaseIdle')));
        }

        return h(
          React.Fragment,
          null,
          h(Note, null, kind === 'qr' ? t('loginHintQr') : t('loginHintWeb')),
          h(Card, { title: kind === undefined ? t('tabLogin') : t(kind === 'qr' ? 'loginKindQr' : 'loginKindWeb'), actions: actions },
            phaseLine,
            // 授权码是一次性的：过期与 code-expired 都只能重新发起，所以要区别提示。
            phase === 'expired'
              ? h(Note, { tone: 'warn' }, t('loginRestartHint'))
              : phase === 'error' && login !== undefined && login.error !== undefined && login.error !== null && login.error.code === 'code-expired'
                ? h(Note, { tone: 'warn' }, t('loginRestartHint'))
                : null,
            typeof (login === undefined ? undefined : login.expiresAtMs) === 'number'
              ? h(Note, null, t('loginExpiresAt', { time: clock(login.expiresAtMs) }))
              : null,
            // 二维码是内容不是样式：宿主给的是完整内联 <svg>，只能原样填进容器。
            kind === 'qr' && typeof (login === undefined ? undefined : login.qrSvg) === 'string' && login.qrSvg !== ''
              ? h('div', { className: 'dsr-qr', dangerouslySetInnerHTML: { __html: login.qrSvg } })
              : kind === 'qr' && running
                ? h('div', { className: 'dsr-empty' }, t('loginQrMissing'))
                : null,
            // web 分支的链接用 <a> 而不是 window.open：新标签页由浏览器决定，
            // 也能被宿主的内容安全策略正常放行。
            kind === 'web' && typeof (login === undefined ? undefined : login.url) === 'string' && login.url !== ''
              ? h(
                  'div',
                  { className: 'dsr-toolbar' },
                  h(
                    'a',
                    { className: 'dsr-link', href: login.url, target: '_blank', rel: 'noreferrer noopener' },
                    t('loginOpenAuthorize')
                  )
                )
              : null
          ),
          // 没有「手粘授权码」入口：网页登录靠回环回调自动收码，
          // 客户端靠 adopt-desktop 自动读取。多一个粘贴框只会让用户以为
          // 主路径不可靠，还要自己从 DevTools 里抠 URL。
          null
        );
      }

      /**
       * 诊断 tab：只读地摊开桌面端探测、生效账号与换号记录。
       *
       * 这里也是「关闭轮询」开关的唯一入口：读不到账号时第一步要确认的是
       * 界面到底还问不问宿主，所以开关必须贴着这些探测字段放。
       */
      function DiagnosticsTab(props) {
        var t = props.t;
        var status = props.status;
        var desktop = status === undefined ? undefined : status.desktop;
        var accounts = status === undefined || !Array.isArray(status.accounts) ? [] : status.accounts;
        var pool = status === undefined ? undefined : status.pool;
        var failover = pool === undefined || pool === null ? undefined : pool.lastFailover;
        var effective = accountById(accounts, status === undefined ? undefined : status.effectiveAccountId);
        var chosen = accountById(accounts, status === undefined ? undefined : status.currentAccountId);
        var pollingOn = props.pollingOn === true;

        /** 布尔三元：`undefined` 不当作 false 印出来，读不到就说读不到。 */
        function boolText(value) {
          if (value === true) return t('yes');
          if (value === false) return t('no');
          return '—';
        }

        var desktopRows = desktop === undefined
          ? [h(Kv, { key: 'none', label: t('diagDesktopState') }, t('diagNoDesktop'))]
          : [
              h(Kv, { key: 'detected', label: t('diagDesktopState') },
                desktop.detected === true ? t('diagDesktopDetected') : t('diagDesktopMissing')),
              h(Kv, { key: 'authPath', label: t('diagAuthPath') }, typeof desktop.authPath === 'string' ? desktop.authPath : '—'),
              h(Kv, { key: 'configDir', label: t('diagConfigDir') }, typeof desktop.configDir === 'string' ? desktop.configDir : '—'),
              h(Kv, { key: 'exists', label: t('diagExists') }, boolText(desktop.exists)),
              h(Kv, { key: 'readable', label: t('diagReadable') }, boolText(desktop.readable)),
              h(Kv, { key: 'reason', label: t('diagReason') },
                desktop.reason === null || desktop.reason === undefined
                  ? '—'
                  : t(reasonKey(desktop.reason))),
              h(Kv, { key: 'keyOrder', label: t('diagKeyOrder') }, boolText(desktop.keyOrderMatchesApp)),
              h(Kv, { key: 'multi', label: t('diagMultiAccount') },
                desktop.multiAccount === true ? t('yes') : t('diagMultiAccountNo')),
              h(Kv, { key: 'adopted', label: t('diagAdopted') }, boolText(desktop.adopted)),
              typeof desktop.nickname === 'string' && desktop.nickname !== ''
                ? h(Kv, { key: 'nickname', label: t('diagNickname') }, desktop.nickname)
                : null,
              typeof desktop.expiresAtMs === 'number'
                ? h(Kv, { key: 'expires', label: t('diagExpires') }, clock(desktop.expiresAtMs))
                : null
            ];

        return h(
          React.Fragment,
          null,
          h(Note, null, t('diagHint')),
          h(Card, { title: t('diagDesktop') },
            desktop !== undefined && desktop.detected !== true
              ? h(Note, { tone: 'warn' }, t('diagNoDesktop'))
              : null,
            h('div', { className: 'dsr-kv' }, desktopRows)
          ),
          h(Card, { title: t('diagRuntime') },
            h(
              'div',
              { className: 'dsr-kv' },
              h(Kv, { key: 'version', label: t('diagVersion') }, status === undefined || status.version === undefined ? '—' : String(status.version)),
              h(Kv, { key: 'schema', label: t('diagSchema') }, status === undefined || status.schemaVersion === undefined ? '—' : String(status.schemaVersion)),
              h(Kv, { key: 'provider', label: t('diagProvider') }, status === undefined ? '—' : String(status.provider === undefined ? PROVIDER_ID : status.provider)),
              h(Kv, { key: 'updated', label: t('diagUpdated') }, status === undefined ? '—' : clock(status.updatedAtMs)),
              h(Kv, { key: 'accounts', label: t('diagAccounts') }, credits(accounts.length)),
              h(Kv, { key: 'current', label: t('diagCurrent') }, chosen === undefined ? '—' : accountLabel(t, chosen)),
              h(Kv, { key: 'effective', label: t('diagEffective') }, effective === undefined ? '—' : accountLabel(t, effective)),
              h(Kv, { key: 'effectiveReason', label: t('diagEffectiveReason') },
                status === undefined || typeof status.effectiveReason !== 'string' || status.effectiveReason === ''
                  ? '—'
                  : status.effectiveReason),
              h(Kv, { key: 'pool', label: t('diagPool') },
                pool === undefined ? '—' : pool.enabled === true ? t('poolOn') : t('poolOff')),
              h(Kv, { key: 'failover', label: t('diagLastFailover') },
                failover === undefined || failover === null
                  ? t('lastFailoverNone')
                  : t('lastFailoverLine', {
                      from: typeof failover.fromId === 'string' ? failover.fromId : '—',
                      to: typeof failover.toId === 'string' ? failover.toId : '—',
                      reason: typeof failover.reason === 'string' && failover.reason !== '' ? failover.reason : t('reasonUnknown')
                    })),
              h(Kv, { key: 'checkin', label: t('diagCheckin') },
                status === undefined || status.checkin === undefined || status.checkin === null
                  ? '—'
                  : clock(status.checkin.lastRunAtMs)),
              h(Kv, { key: 'polling', label: t('diagPolling') },
                pollingOn ? t('diagPollingOn') : t('diagPollingOff'))
            ),
            h(
              'div',
              { className: 'dsr-toolbar' },
              h(Button, {
                onClick: function () {
                  props.onSetPolling(!pollingOn);
                }
              }, pollingOn ? t('diagPollingStop') : t('diagPollingResume')),
              h(Button, {
                disabled: props.busy,
                onClick: function () {
                  void props.perform('refresh', { force: true }, function () {
                    return '';
                  });
                }
              }, t('refresh'))
            )
          )
        );
      }

      /**
       * 设置页外壳：四个 tab 共用一次 store 订阅与一个动作包装。
       *
       * `perform` 只负责置忙与把错误写成一行提示；重读状态由动作自己的返回驱动，
       * 因为有些动作（`login-web`、`test-account`）成功时并不改状态文档。
       */
      function SettingsSection(props) {
        var t = props.t;
        var state = useStatus();
        var status = state[0];
        var reload = state[1];
        var busyState = React.useState(false);
        var busy = busyState[0];
        var setBusy = busyState[1];
        var noticeState = React.useState('');
        var notice = noticeState[0];
        var setNotice = noticeState[1];
        var tabState = React.useState('accounts');
        var activeTab = tabState[0];
        var setActiveTab = tabState[1];
        var pollingState = React.useState(true);
        var pollingOn = pollingState[0];
        var setPollingState = pollingState[1];

        /**
         * 统一包装：置忙、发动作、把错误转成一行提示。
         *
         * 信封里带 `status`/`login` 的已由 {@link act} 铺进快照；剩下的动作
         * （签到、导入导出、测试、手粘码）只回业务结果，需要再读一次状态。
         *
         * `options.signal` 用于让排队中的写回能被超时中止（见 enqueueSettings）。
         */
        function perform(action, body, describe, options) {
          var performLifecycle = lifecycle;
          setBusy(true);
          return act(action, body, options).then(function (result) {
            // 停用或跨代后不再碰组件状态，也不再补发一次状态请求
            // （队列里被中止 / 跨代的任务会走到这里）。
            if (disposed || performLifecycle !== lifecycle) return result;
            // `ok:false` 不一定带 error：`test-account` 探测不通过、登录动作失败
            // 过期都只是「结果不理想」，它们的业务数据（probe / login）仍然要显示。
            var failed = result !== undefined && result.ok === false;
            var hasError = failed && result.error !== undefined && result.error !== null;
            if (hasError) setNotice(errorText(t, result.error));
            else setNotice(typeof describe === 'function' ? describe(result) || '' : '');
            setBusy(false);
            if (
              result !== undefined && result.ok === true &&
              result.status === undefined && result.login === undefined
            ) {
              void loadStatus();
            }
            return result;
          });
        }

        /** 起一个登录会话：宿主回 `login` 文档，相位从下一次轮询开始推进。 */
        function onStartLogin(kind) {
          var action = kind === 'qr' ? 'login-qr' : 'login-web';
          setActiveTab('login');
          void perform(action, {}, function () {
            return '';
          });
        }

        var tabs = [
          { key: 'accounts', label: 'tabAccounts' },
          { key: 'models', label: 'tabModels' },
          { key: 'login', label: 'tabLogin' },
          { key: 'diag', label: 'tabDiag' }
        ];
        /** tab 内部 id → 文案键。切分 id 与文案键，`t()` 只收文案键，不收路由名。 */
        var TAB_LABEL_KEYS = {
          accounts: 'tabAccounts',
          models: 'tabModels',
          login: 'tabLogin',
          diag: 'tabDiag'
        };

        /** 一个 tab 面板；`hidden` 而不是卸载，切回来时表单内容还在。 */
        function panel(key, children) {
          return h(
            'div',
            { className: 'dsr-panel', role: 'tabpanel', 'aria-label': t(TAB_LABEL_KEYS[key]), hidden: activeTab !== key },
            children
          );
        }

        var accounts = status === undefined || !Array.isArray(status.accounts) ? undefined : status.accounts;
        var currentAccount = accountById(accounts, status === undefined ? undefined : status.currentAccountId);
        var version = status === undefined || status.version === undefined ? '' : 'v' + String(status.version);
        var schemaTooNew =
          status !== undefined && typeof status.schemaVersion === 'number' && status.schemaVersion > KNOWN_SCHEMA_VERSION;

        return h(
          'div',
          { className: 'dsr-root', 'data-raccoon-settings': true },
          h(
            'div',
            { className: 'dsr-head' },
            h(
              'div',
              { className: 'dsr-heading' },
              h(SectionIcon, { size: 28, active: true }),
              h('h2', { className: 'dsr-title' }, t('title')),
              h('span', { className: 'dsr-version' }, version)
            ),
            h('p', { className: 'dsr-desc' }, t('subtitle')),
            currentAccount === undefined
              ? null
              : h('p', { className: 'dsr-desc' }, t('effectiveLine', { label: accountLabel(t, currentAccount) }))
          ),
          status === undefined
            ? h(Note, { tone: 'warn' }, t('statusUnavailable'))
            : null,
          schemaTooNew ? h(Note, { tone: 'warn' }, t('olderSchema')) : null,
          notice === '' ? null : h(Note, null, notice),
          h(
            'div',
            { className: 'dsr-tabs', role: 'tablist' },
            tabs.map(function (tab) {
              return h(
                'button',
                {
                  key: tab.key,
                  type: 'button',
                  role: 'tab',
                  className: 'dsr-tab',
                  'data-active': String(activeTab === tab.key),
                  'aria-selected': activeTab === tab.key,
                  onClick: function () {
                    setActiveTab(tab.key);
                  }
                },
                t(tab.label)
              );
            })
          ),
          panel('accounts', h(AccountsTab, {
            t: t,
            status: status,
            busy: busy,
            perform: perform,
            setBusy: setBusy,
            setNotice: setNotice,
            onStartLogin: onStartLogin
          })),
          panel('models', h(ModelsTab, {
            t: t,
            status: status,
            busy: busy,
            perform: perform,
            setNotice: setNotice
          })),
          panel('login', h(LoginTab, {
            t: t,
            status: status,
            busy: busy,
            perform: perform,
            onStartLogin: onStartLogin,
            onLoggedIn: reload,
            requestLoginStatus: function (signal) {
              return act('login-status', {}, signal === undefined ? undefined : { signal: signal });
            }
          })),
          panel('diag', h(DiagnosticsTab, {
            t: t,
            status: status,
            busy: busy,
            perform: perform,
            pollingOn: pollingOn,
            onSetPolling: function (next) {
              setPollingState(next);
              setPolling(next);
              reload();
            }
          }))
        );
      }

      /** 设置页图标：一只浣熊的简化轮廓（内联 SVG，经典脚本里没有资源管线）。 */
      function SectionIcon(props) {
        var size = typeof props.size === 'number' ? props.size : 16;
        return h(
          'svg',
          {
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': true,
            style: { flexShrink: 0, color: props.active === true ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-tertiary)' }
          },
          h('path', { d: 'M4 10a3 3 0 1 1 4.6-3.8h6.8A3 3 0 1 1 20 10v4a6 6 0 0 1-6 6h-4a6 6 0 0 1-6-6z' }),
          h('circle', { cx: '9.5', cy: '12', r: '1' }),
          h('circle', { cx: '14.5', cy: '12', r: '1' }),
          h('path', { d: 'M12 14.5v1.5' })
        );
      }

      /**
       * 输入框左侧的积分胶囊（`conversation.input.left`）。
       *
       * 读数取「手选账号 → 实际生效账号 → 第一条有余额的」，因为池开启时用户看到的
       * 余额应当是下一次请求会花掉的那份。点开是逐账号余额 + 一键切换。
       */
      function CreditPill(props) {
        var t = props.t;
        var state = useStatus();
        var status = state[0];
        // 用户在设置里关了「输入框旁显示积分」就直接不渲染 ——
        // 此前这个开关只存在状态里、界面照旧显示，点了等于没点。
        if (status !== undefined && status.state !== undefined && status.state.composerPill === false) return null;
        var openState = React.useState(false);
        var open = openState[0];
        var setOpen = openState[1];
        var busyState = React.useState(false);
        var busy = busyState[0];
        var setBusy = busyState[1];
        var total = pillTotal(status);
        var accounts = status === undefined || !Array.isArray(status.accounts) ? [] : status.accounts;
        var currentId = status === undefined ? undefined : status.currentAccountId;

        /**
         * 点胶囊外面收起下拉。
         *
         * 只在真正展开时挂监听，收起来立刻摘掉：输入框旁边常驻一个 document 级
         * 监听会让每一次点击都过一遍这里。
         */
        React.useEffect(function () {
          if (!open) return undefined;
          function onDoc(event) {
            // 事件目标可能是文本节点，`closest` 不一定存在；不拦就等于点一下就关。
            var target = event.target;
            if (target !== null && target !== undefined && typeof target.closest === 'function' && target.closest('[data-raccoon-pill]') !== null) return;
            setOpen(false);
          }
          document.addEventListener('mousedown', onDoc);
          return function () {
            document.removeEventListener('mousedown', onDoc);
          };
        }, [open]);

        function switchTo(id) {
          if (id === currentId) {
            setOpen(false);
            return;
          }
          setBusy(true);
          void act('switch-account', { accountId: id }).then(function (result) {
            return loadStatus().then(function () {
              setBusy(false);
              if (result === undefined || result.ok !== false) setOpen(false);
            });
          });
        }

        var rows = accounts.map(function (account) {
          var rowTotal = pick(account, ['credits', 'total']);
          return h(
            'div',
            { key: account.id, className: 'dsr-pop-row' },
            h(
              'span',
              { className: 'dsr-pop-name' },
              h('span', null, accountLabel(t, account)),
              typeof account.expiresAtMs === 'number'
                ? h('span', { className: 'dsr-sub' }, t('pillExpiresAt', { time: clock(account.expiresAtMs) }))
                : null
            ),
            h(
              'span',
              { className: 'dsr-pop-value' },
              account.id === currentId ? h(Badge, null, t('pillCurrent')) : null,
              ' ',
              typeof rowTotal === 'number' ? credits(rowTotal) : t('pillUnknown'),
              account.id === currentId
                ? null
                : h(Button, { disabled: busy, onClick: function () { switchTo(account.id); } }, t('pillSwitch'))
            )
          );
        });

        return h(
          'div',
          { className: 'dsr-pill', 'data-raccoon-pill': true },
          h(
            'button',
            {
              type: 'button',
              className: 'dsr-pill-btn',
              title: t('pillTitle'),
              onClick: function () {
                setOpen(!open);
              }
            },
            typeof total === 'number' ? t('pillValue', { name: t('pillName'), total: credits(total) }) : t('pillValue', { name: t('pillName'), total: t('pillUnknown') })
          ),
          open
            ? h(
                'div',
                { className: 'dsr-pop' },
                h(
                  'div',
                  { className: 'dsr-pop-head' },
                  h('span', null, t('pillBalance')),
                  typeof total === 'number' ? h('span', null, credits(total)) : h('span', null, t('pillUnknown'))
                ),
                accounts.length === 0 ? h('div', { className: 'dsr-empty' }, t('pillNoAccounts')) : rows,
                accounts.length === 0 ? null : h('div', { className: 'dsr-sub' }, t('pillSwitchHint'))
              )
            : null
        );
      }

      /**
       * 胶囊的门控：只在当前 provider 是 `raccoon` 时整块渲染。
       *
       * 优先看 `next`（当前选择）。新对话没有 `next` 时不退回 `lastUsed`
       * （那是上一轮对话的模型，会让非小浣熊模型也显示小浣熊积分）；
       * 只有已经有内容的会话才把 `lastUsed` 当作当前模型。
       */
      function CreditPillGate(props) {
        // 旧宿主不提供 useProjection：无从判断 provider，保持原来的「先显示」行为。
        if (typeof props.useProjection !== 'function') return h(CreditPill, props);
        var hasActivity = false;
        try {
          if (typeof props.useConversation === 'function') {
            hasActivity =
              props.useConversation(function (snapshot) {
                return snapshot !== undefined && snapshot.activeTargets !== undefined && snapshot.activeTargets.size > 0;
              }) === true;
          }
        } catch (error) {
          hasActivity = false;
        }
        try {
          // 与框架的 conversationPhase 同款判据：已有消息或正在运行都算「不是新对话」。
          if (typeof props.useSession === 'function') {
            hasActivity =
              props.useSession(function (session) {
                return session.running === true || (session.blank !== true && session.awaitingFirstTurn !== true);
              }) === true || hasActivity;
          }
        } catch (error) {
          // 读不到会话状态时保留 activeTargets 的结论。
        }
        var next;
        try {
          var projection =
            typeof props.useProjection === 'function' ? props.useProjection('modelSelection') : undefined;
          if (projection !== undefined && projection !== null) {
            next =
              projection.next === undefined || projection.next === null
                ? (hasActivity ? projection.lastUsed : undefined)
                : projection.next;
          }
        } catch (error) {
          next = undefined;
        }
        var provider = next === undefined || next === null ? undefined : next.provider;
        if (provider !== PROVIDER_ID) return null;
        return h(CreditPill, props);
      }

      /**
       * 插件模块本体：`inject` 声明依赖的服务，`apply` 在服务就绪时注册槽位。
       *
       * `t` 在 apply 里绑定后逐层以 props 传下去，而不是让每个组件自己去 `ctx.locale`：
       * 组件是纯函数，拿不到 ctx，自己找全局会退化成隐式依赖。
       */
      function apply(ctx) {
        // 同一个 factory 可能被重新 apply：每次启用都从「未停用」开始，并领一个代号。
        // 先清共享 store 再领代号：上一代的 teardown 可能还没跑（或被代号挡下），
        // 不清就会把上一代的草稿、队列与快照带进新会话。
        disposed = false;
        resetStore();
        var lifecycleToken = ++lifecycle;
        var namespace = BUNDLE_NAME;
        injectStyleOnce(BUNDLE_NAME + '/client.css', CSS);
        ctx.effect(function () {
          return ctx.locale.register(namespace, { zh: zh, en: en });
        }, BUNDLE_NAME + ': locale');
        var t = ctx.locale.bind(namespace);

        /**
         * 注册一个槽位。
         *
         * 内层 try/catch 不可省：`ctx.slots.inject(name, cb)` 的回调是**晚执行**的
         * （等宿主声明那个槽位），抛出的异常会被重新抛到渲染器之外，外层 try 抓不到，
         * 结果就是整页空白而控制台只有一条与本插件无关的堆栈。
         */
        function injectSlot(name, register) {
          try {
            return ctx.slots.inject(name, function () {
              try {
                return register();
              } catch (error) {
                console.error('[dsh-connect-raccoon] 槽位注册失败（' + name + '，不影响模型路由）：', error);
                return undefined;
              }
            });
          } catch (error) {
            console.error('[dsh-connect-raccoon] 槽位注入失败（' + name + '，不影响模型路由）：', error);
            return undefined;
          }
        }

        // 设置页侧栏入口；id 同时驱动侧栏过滤与图标匹配，order 挑 60 排在官方页之后。
        injectSlot('settings.section', function () {
          return ctx.slots.register(
            {
              name: 'settings.section',
              id: SECTION_ID,
              order: 60,
              label: function () {
                return t('navLabel');
              },
              locale: namespace,
              inject: function () {
                return { t: t };
              }
            },
            SettingsSection
          );
        });

        // 侧栏图标：id 必须等于 section 的 id，props 是 `{ size, active }`。
        injectSlot('settings.section.icon', function () {
          return ctx.slots.register(
            {
              name: 'settings.section.icon',
              id: SECTION_ID,
              locale: namespace
            },
            SectionIcon
          );
        });

        // 输入框左侧的积分胶囊：坐在模型选择器旁边，与「这个 provider 在用」同一位置。
        injectSlot('conversation.input.left', function () {
          return ctx.slots.register(
            {
              name: 'conversation.input.left',
              id: BUNDLE_NAME + '-credits',
              order: 4,
              locale: namespace,
              inject: function () {
                return { t: t };
              }
            },
            CreditPillGate
          );
        });

        // 全局提示与自动补领：常驻 shell.overlay，不占任何可见区域。
        injectSlot('shell.overlay', function () {
          return ctx.slots.register(
            {
              name: 'shell.overlay',
              id: BUNDLE_NAME + '-auto-claim',
              locale: namespace,
              inject: function () {
                return { t: t };
              }
            },
            AutoClaimRunner
          );
        });

        // 插件卸载/停用时不留下定时器与在途请求；快照也丢掉，换插件后不要看到旧读数。
        ctx.effect(function () {
          return function () {
            // 旧实例的 teardown 可能在重新 apply 之后才跑：只清理自己那一代。
            if (lifecycleToken !== lifecycle) return;
            // 先置位再中止：中止会让在途任务 settle，它们的后续逻辑必须看到「已停用」。
            disposed = true;
            // 定时器、在途请求、写回队列、草稿与快照由同一个入口清理。
            resetStore();
            // 自动补领的提示与幂等记录跟着插件生命周期走：重新启用后是全新状态。
            autoClaimSubscribers.clear();
            autoClaimLog.key = '';
            autoClaimLog.done = new Map();
            autoClaimLog.attempts = new Map();
            autoClaimLog.nextAt = new Map();
            autoClaimLog.notices = [];
            captchaSlot.listeners.clear();
            if (captchaSlot.holder === 'auto' && typeof captchaSlot.cancel === 'function') {
              try {
                captchaSlot.cancel();
              } catch (error) {
                void error;
              }
            }
            captchaSlot.holder = undefined;
            captchaSlot.cancel = undefined;
            captchaSlot.teardown = undefined;
            if (typeof document !== 'undefined' && document.documentElement !== undefined) {
              try {
                document.documentElement.classList.remove('dsr-captcha-invisible');
              } catch (error) {
                void error;
              }
            }
          };
        }, BUNDLE_NAME + ': store');
      }

      return {
        name: BUNDLE_NAME,
        inject: ['slots', 'locale'],
        apply: apply
      };
    }
  });
})();
