/**
 * LLM 适配器：把「一个提供商 + N 个 OpenCode Go 账号」做成一个模型选择项。
 *
 * 一次请求的决策链：
 *   1. 取用量（缓存 60s，冷启动最多等 2.5s）；
 *   2. 会话已钉号且该号健康 → 沿用（保上下文/缓存一致性）；
 *   3. 否则按 score 选最高分号并钉住；
 *   4. 请求失败按类型分流：鉴权失败/额度耗尽/限流 → 冷却该号、换下一个；
 *      流已经开始吐字之后再失败就不再换号（避免重复输出），直接抛给上层。
 *
 * 响应里的 usage.opencode.allowance 会累计进本地用量计，作为曲线之外的补充证据。
 */
import { resolveAccountKey } from './api-keys.mjs'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { recordError } from './errorlog.mjs'
import { inferenceRequestHeaders } from './identity.mjs'
import { chooseAccount, isExhausted, pickContentFilterFallback } from './pool.mjs'
import { buildRequestBody, countImageBlocks, estimateInputTokens, fitMaxTokens, parseTokenBudgetError } from './serialize.mjs'
import { parseSse, translate } from './sse.mjs'
/** 冷启动时等用量数据的上限。 */
const USAGE_WAIT_MS = 2500
/** 空闲超时：这么久没有任何 chunk 就认为连接死了。 */
const IDLE_TIMEOUT_MS = 180000
/** 发给模型的图片长边上限（超了让附件服务缩放，省 allowance）。 */
const MAX_IMAGE_EDGE = 2048
/** 单张图片编码后的字节上限。 */
const MAX_IMAGE_BYTES = 2 * 1024 * 1024
/** 图片 data URL 缓存条数（同一会话多轮会反复带历史图，别每轮重编码）。 */
const IMAGE_CACHE_ENTRIES = 24

/** 把图片解析失败的原因记到磁盘，便于定位（附件服务未命中/报错时）。 */
function logImageError(error, attachment) {
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const line = `${new Date().toISOString()} ${attachment?.attachmentId} ${String(error?.stack || error)}\n`
    appendFileSync(join(home, 'tmp', 'opencode-img-error.log'), line)
  } catch { /* 诊断日志写不了就算了 */ }
}

/** 附件服务 readImageRequest 不可用时的兜底：直接读内容寻址的原始对象字节。 */
function readAttachmentObjectRaw(attachment) {
  try {
    const id = String(attachment?.attachmentId ?? '')
    const hex = id.startsWith('sha256:') ? id.slice(7) : id
    if (!/^[0-9a-f]{64}$/.test(hex)) return undefined
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const p = join(home, 'attachments', 'v1', 'objects', hex.slice(0, 2), hex)
    if (!existsSync(p)) return undefined
    const data = readFileSync(p)
    const declared = attachment?.mediaType
    const mediaType = (declared === 'image/png' || declared === 'image/jpeg' || declared === 'image/webp' || declared === 'image/gif') ? declared : 'image/png'
    return { data, mediaType }
  } catch {
    return undefined
  }
}

/** 鉴权类失败冷却 30 分钟。 */
const AUTH_COOLDOWN_MS = 30 * 60 * 1000
/** 普通限流冷却 3 分钟。 */
const RATE_COOLDOWN_MS = 3 * 60 * 1000
/**
 * 连接类失败（DNS/连接重置/本机网络抖动）冷却：15 秒。
 * 这种失败跟账号没关系，按 3 分钟冷却会把三个号一起锁死，用户看到「全部冷却」。
 */
/** 一轮账号全失败后，最多再来几轮（限流/5xx）。 */
const MAX_ROUNDS = 2
/** 第二轮前的默认退避（毫秒）；config.retryBackoffMs 可覆盖。 */
const DEFAULT_RETRY_BACKOFF_MS = 2500
/** 重试的总时间预算：超过就认命报错，别让用户等太久。 */
const RETRY_WINDOW_MS = 30000
/** 流已经开始吐字后断开：只把这个号短暂避开，避免下一轮又立刻撞上同一个坏连接。 */
const MID_STREAM_COOLDOWN_MS = 20 * 1000
/** 流中断后最多自动续写几次（超过就如实报错，不无限重连）。 */
const MAX_MIDSTREAM_RECOVERIES = 3
/** 断流续写时附给模型的指令：只存在于插件内部的续写请求里，不写进会话历史。 */
const CONTINUE_PROMPT = '[系统续写指令] 上一个连接在输出途中被中断。请紧接着你已经输出的内容的最后一个字继续写，不要重复已输出的部分，不要从头开始，也不要提及这次中断或道歉。'

/** sleep 小工具。 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 给异步迭代器套一个空闲超时：每个元素都会重置计时器。
 * @param {AsyncIterable} source - 源迭代器。
 * @param {number} idleMs - 空闲毫秒数。
 * @param {() => void} onIdle - 超时回调（一般是 abort）。
 * @returns {AsyncGenerator} 包装后的迭代器。
 */
async function* withIdleTimeout(source, idleMs, onIdle) {
  let timer
  const arm = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(onIdle, idleMs)
    if (typeof timer.unref === 'function') timer.unref()
  }
  try {
    arm()
    for await (const item of source) {
      arm()
      yield item
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** 构造带 code 的适配器错误。 */
function adapterError(message, code, status) {
  const error = new Error(message)
  error.code = code
  if (status !== undefined) error.status = status
  return error
}

/**
 * 把 fetch 的 `TypeError: fetch failed` 展开成真正的原因链。
 * undici 只把「connect ECONNREFUSED / ENOTFOUND / ECONNRESET / UND_ERR_SOCKET」这些
 * 细节放在 `error.cause` 里，只看 message 永远只有一句 fetch failed。
 * @param {unknown} error - 捕获到的错误。
 * @returns {string} 形如 `TypeError fetch failed <- Error connect ECONNREFUSED 1.2.3.4:443`。
 */
export function describeError(error) {
  const parts = []
  let current = error
  let depth = 0
  while (current !== undefined && current !== null && depth < 4) {
    const bits = []
    if (current.name !== undefined) bits.push(String(current.name))
    if (current.code !== undefined) bits.push(`code=${current.code}`)
    if (current.errno !== undefined) bits.push(`errno=${current.errno}`)
    if (current.syscall !== undefined) bits.push(`syscall=${current.syscall}`)
    if (current.address !== undefined) bits.push(`address=${current.address}`)
    if (current.port !== undefined) bits.push(`port=${current.port}`)
    if (current.message !== undefined) bits.push(String(current.message).slice(0, 200))
    if (bits.length > 0) parts.push(bits.join(' '))
    current = typeof current === 'object' ? current.cause : undefined
    depth += 1
  }
  return parts.length > 0 ? parts.join(' <- ') : String(error)
}

/**
 * 这类失败值得在时间窗内重试一轮：限流、上游 5xx、连接抖动。
 * 鉴权失败/额度打满/请求本身非法都不重试（重试只会更糟）。
 * @param {Error|undefined} error - 上一轮的错误。
 * @returns {boolean} 是否可重试。
 */
function isTransientFailure(error) {
  const code = error?.code
  return code === 'RATE_LIMIT' || code === 'SERVER' || code === 'TRANSPORT'
}

export class OpenCodeGoAdapter {
  /**
   * @param {object} options - { ctx, getConfig, state, usage, logger }。
   */
  constructor({ ctx, getConfig, state, usage, logger }) {
    this.ctx = ctx
    this.getConfig = getConfig
    this.state = state
    this.usage = usage
    this.logger = logger
    /** 图片 data URL 缓存（attachmentId+目标尺寸 → data URL）。 */
    this.imageCache = new Map()
  }

  /** 提供商展示信息。 */
  providerInfo(provider) {
    const config = this.getConfig()
    return { id: provider, name: config.provider.name }
  }

  /** 重试策略：适配器自己换号，关闭外层重试，避免双重重试放大额度消耗。 */
  providerRetryPolicy() {
    return {
      mode: 'normal',
      maxRetries: 0,
      retryableCodes: [],
      initialDelayMs: 500,
      maxDelayMs: 5000,
      jitterRatio: 0.1,
    }
  }

  /**
   * 绑定一次调用的适配器代际（DSH 0.2.x 契约）：
   * 运行时先要 model 元数据，再通过返回的 stream 分发，保证「解析能力」和「真正发请求」
   * 用的是同一代适配器。基类就是这两步，插件里必须显式提供——运行时直接调 adapter.prepareCall。
   */
  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: (options) => this.stream(options) }
  }

  /** 图片请求计费：Go 的响应自带 allowance，不走本地图片估算。 */
  imageRequestPricing() {
    return undefined
  }

  /**
   * 图片请求目标：长边超过 2048 就让附件服务等比缩小，编码字节再压到 2MB 以内。
   * （附件服务按「长边 + 字节上限」派生确定性变体，这里只给目标。）
   */
  imageRequestTarget(_provider, _model, image) {
    const width = Number.isFinite(image?.width) && image.width > 0 ? image.width : 1024
    const height = Number.isFinite(image?.height) && image.height > 0 ? image.height : 1024
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(width, height))
    const soft = Math.min(Number.isFinite(image?.bytes) && image.bytes > 0 ? image.bytes : MAX_IMAGE_BYTES, MAX_IMAGE_BYTES)
    return {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      maxImageBytes: MAX_IMAGE_BYTES,
      imageTargetBytes: soft,
    }
  }

  /**
   * 把一张图解析成 data URL（带缓存）。
   *
   * 走官方附件服务的 `readImageRequest(ref, target, signal)`：它按 route 目标尺寸/字节
   * 派生确定性变体（带磁盘缓存），返回 { data, mediaType, ... }。
   * @param {object} block - DSH 的 image 块（带 attachment）。
   * @param {string} provider - 提供商 route。
   * @param {string} model - 模型 id。
   * @param {AbortSignal} [signal] - 取消信号。
   * @returns {Promise<string|undefined>} data URL；拿不到返回 undefined（调用方降级成占位文字）。
   */
  async resolveImage(block, provider, model, signal) {
    const attachment = block?.attachment
    if (attachment === undefined || attachment === null) return undefined
    const attachments = typeof this.ctx.get === 'function' ? this.ctx.get('attachments') : undefined

    const target = this.imageRequestTarget(provider, model, attachment)
    const key = `${attachment.attachmentId}|${target.width}x${target.height}|${target.maxImageBytes}|${target.imageTargetBytes}`
    const cached = this.imageCache.get(key)
    if (cached !== undefined) return cached
    let version
    if (attachments !== undefined && typeof attachments.readImageRequest === 'function') {
      try {
        version = await attachments.readImageRequest(attachment, target, signal)
      } catch (error) {
        logImageError(error, attachment)
      }
    } else {
      logImageError(new Error('attachments service unavailable'), attachment)
    }
    if (version === undefined || version === null || version.data === undefined) {
      version = readAttachmentObjectRaw(attachment)
    }
    if (version === undefined || version === null || version.data === undefined) return undefined
    const mediaType = typeof version.mediaType === 'string' ? version.mediaType : attachment.mediaType ?? 'image/png'
    const base64 = Buffer.from(version.data).toString('base64')
    const url = `data:${mediaType};base64,${base64}`
    if (this.imageCache.size >= IMAGE_CACHE_ENTRIES) {
      const oldest = this.imageCache.keys().next().value
      if (oldest !== undefined) this.imageCache.delete(oldest)
    }
    this.imageCache.set(key, url)
    return url
  }

  /** 模型声明的输入模态（缺省按多模态处理）。 */
  modalitiesOf(model) {
    return Array.isArray(model?.input) && model.input.length > 0 ? [...model.input] : ['text', 'image']
  }

  /** 模型目录（来自配置，稳定可预期）。 */
  async listModels(provider) {
    const config = this.getConfig()
    return config.models.map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      description: `${config.provider.name} · ${config.accounts.length} 个账号自动选号`,
      inputModalities: this.modalitiesOf(model),
    }))
  }

  /** 解析单个模型的元数据（上下文、默认输出上限、推理档位）。 */
  async resolveModel(provider, model, _signal) {
    const config = this.getConfig()
    const found = config.models.find((entry) => entry.id === model) ?? config.models[0]
    return {
      provider,
      id: model,
      name: found.id === model ? found.name : model,
      inputModalities: this.modalitiesOf(found),
      context: { contextWindow: found.contextWindow },
      defaultMaxTokens: found.maxTokens,
      reasoning: {
        efforts: Object.keys(found.efforts).map((id) => ({
          id,
          name: id === 'off' ? 'Off' : id.charAt(0).toUpperCase() + id.slice(1),
          description: id === 'off' ? '不思考，最省额度' : id === 'max' ? '极限思考，最费额度' : `思考强度 ${id}`,
        })),
        defaultEffort: found.defaultEffort,
      },
    }
  }

  /** 冷启动等一会儿用量数据，避免「没数据 → 全 NaN → 随便选」。 */
  async warmUsage(config) {
    const pending = Promise.allSettled(config.accounts.map((account) => this.usage.refresh(account)))
    await Promise.race([pending, sleep(USAGE_WAIT_MS)])
  }

  /** 选号 + 钉住，返回账号。 */
  async pickAccount(config, sessionId, exclude) {
    // 本轮「没打满」的号如果都被试过了，先清空排除集重新轮转：
    // 否则 chooseAccount 会落到已打满（100%）的号上——发出去也必然吃额度错误。
    // 只换候选，不加等待：保持「选一个号发出去，由上游返回真实错误」的语义。
    if (exclude !== undefined && exclude.size > 0) {
      const usable = config.accounts.filter((account) => !isExhausted(this.usage.usage(account.id)))
      if (usable.length > 0 && usable.every((account) => exclude.has(account.id))) exclude.clear()
    }
    const pick = chooseAccount({
      accounts: config.accounts,
      usageOf: (id) => this.usage.usage(id),
      cooldownOf: (id) => this.state.cooldown(id),
      config,
      sessionId,
      state: this.state,
      exclude,
    })
    if (pick.account !== undefined && sessionId !== undefined) {
      this.state.pinSession(sessionId, pick.account.id, pick.reason)
    }
    return pick
  }

  /**
   * 失败分流：冷却账号、必要时拉一次用量确认是不是月额度打满。
   * @param {object} account - 出问题的账号。
   * @param {number} status - HTTP 状态。
   * @param {string} bodyText - 响应体片段。
   * @returns {{error: Error, code: string}} 归一化错误。
   */
  async onFailure(account, status, bodyText) {
    const snippet = String(bodyText ?? '').slice(0, 300)
    // 地区/工作区限制是**模型级**错误：换账号也一样被拒，所以不冷却账号、也不换号重试。
    if (status === 403 && /RegionError|not available in your country|not available in your region|地区/i.test(snippet)) {
      return {
        error: adapterError(`该模型在当前网络/地区不可用（HTTP 403）：${snippet}`, 'MODEL_UNAVAILABLE', status),
        code: 'model',
      }
    }
    // 工作区隐私设置拦下的模型（会训练请求数据的那些）也是**模型级**错误：
    // 换账号没用、更不该把号冷却掉，让用户去 Console › Settings › Privacy 打开即可。
    if (status === 400 && /trains? on (request|your)|train(ing)? on request data|请求数据.*训练/i.test(snippet)) {
      return {
        error: adapterError(`该模型被工作区隐私设置挡住（HTTP 400，需要 Console › Settings › Privacy 打开「允许会训练请求数据的付费端点」）：${snippet}`, 'MODEL_UNAVAILABLE', status),
        code: 'model',
      }
    }
    if (status === 401 || status === 403) {
      this.state.setCooldown(account.id, Date.now() + AUTH_COOLDOWN_MS)
      return { error: adapterError(`账号 ${account.label} 鉴权失败（HTTP ${status}）`, 'AUTH', status), code: 'auth' }
    }
    if (status === 402 || status === 429) {
      const usage = await this.usage.refresh(account, { force: true }).catch(() => undefined)
      const exhausted = isExhausted(usage)
      const exhaustedResets = ['rolling', 'weekly', 'monthly']
        .map((key) => usage?.[key])
        .filter((win) => win !== undefined && win !== null
          && ((typeof win.percent === 'number' && win.percent >= 100)
            || (typeof win.status === 'string' && /exhaust|limit|blocked/i.test(win.status))))
        .map((win) => win.resetsAt)
        .filter((value) => typeof value === 'number' && Number.isFinite(value))
      const resetsAt = exhaustedResets.length > 0 ? Math.max(...exhaustedResets) : usage?.monthly?.resetsAt
      const until = exhausted && typeof resetsAt === 'number' ? resetsAt : Date.now() + RATE_COOLDOWN_MS
      this.state.setCooldown(account.id, until)
      const code = exhausted ? 'QUOTA' : 'RATE_LIMIT'
      return { error: adapterError(`账号 ${account.label} ${exhausted ? '额度已用尽' : '被限流'}（HTTP ${status}）${snippet}`, code, status), code }
    }
    if (status === 413) {
      return {
        error: adapterError(`请求体超过网关 64 MiB 上限（HTTP 413），去掉图片后仍超——请压缩会话后重试：${snippet}`, 'CONTEXT_TOO_LARGE', status),
        code: 'provider',
      }
    }
    if (status >= 500) {
      this.state.setCooldown(account.id, Date.now() + RATE_COOLDOWN_MS)
      return { error: adapterError(`账号 ${account.label} 上游错误（HTTP ${status}）${snippet}`, 'SERVER', status), code: 'server' }
    }
    // 4xx 分两类：额度（换号有效、冷却本号）与请求本身非法（换号无效、不得冷却）。
    // 判据见 test/unit.test.mjs 的「请求非法不冷却账号」用例。
    const REQUEST_SHAPE_HINT = /tool_calls|tool_call_id|must be followed by tool messages|invalid_request_error|insufficient tool messages|messages\b.*\binvalid/i
    if (REQUEST_SHAPE_HINT.test(snippet)) {
      return {
        error: adapterError(
          `账号 ${account.label} 拒绝了请求本身（HTTP ${status}，与额度无关）：${snippet}`,
          'PROVIDER_ERROR',
          status,
        ),
        code: 'provider',
      }
    }
    if (/quota|usage limit|limit exceeded|额度|exceeded|monthly limit|out of credit/i.test(snippet)) {
      this.state.setCooldown(account.id, Date.now() + RATE_COOLDOWN_MS)
      return { error: adapterError(`账号 ${account.label} 额度不足（HTTP ${status}）${snippet}`, 'QUOTA', status), code: 'quota' }
    }
    return { error: adapterError(`账号 ${account.label} 请求失败（HTTP ${status}）${snippet}`, 'PROVIDER_ERROR', status), code: 'provider' }
  }

  /** 成功收尾记账：本地用量计 + 清冷却。 */
  record(account, info) {
    try {
      this.state.clearCooldown(account.id)
      this.state.addLocal(account.id, {
        usd: info.allowance ?? 0,
        inputTokens: info.usage?.inputTokens ?? 0,
        outputTokens: info.usage?.outputTokens ?? 0,
        cacheReadTokens: info.usage?.cacheReadTokens ?? 0,
      })
    } catch { /* 记账失败不影响主链路 */ }
  }

  /**
   * 主入口：流式生成。
   * @param {object} options - GenerateOptions。
   * @returns {AsyncGenerator} StreamChunk。
   */
  async *stream(options) {
    const config = this.getConfig()
    const modelMeta = config.models.find((model) => model.id === options.model) ?? config.models[0]
    const sessionId = typeof options.sessionId === 'string' && options.sessionId !== '' ? options.sessionId : undefined
    await this.warmUsage(config)

    const effortKey = options.reasoningEffort
    const effort = effortKey !== undefined && modelMeta.efforts[effortKey] !== undefined
      ? modelMeta.efforts[effortKey]
      : modelMeta.efforts[modelMeta.defaultEffort]

    const images = countImageBlocks(options.messages)
    if (images > 0) {
      this.logger?.info?.(`[opencode-go-pool] 请求含 ${images} 张图片，按 image_url(data URL) 发送`)
    }
    // 输出的 max_tokens 可以在「输入 + 输出超过窗口」时被下调（见下面的前置校验与 400 兜底）。
    let maxTokensOverride
    // content_filter 时换模型重试用：换过的模型与已用次数。
    let modelOverride
    let contentFilterSameRetries = 0
    let contentFilterSwitched = false
    // 流中断恢复状态（整次 stream() 调用内有效）：
    //   recoveries          已经自动续写了几次
    //   recoveryIndexOffset 续写请求的块序号要接在已经发出的块后面，不能从 0 重来
    //   visibleText         已经吐给用户的正文（不含 reasoning）；续写时作为 assistant 前缀发回
    //   continuationMessages 非 null 时，请求体 = 原始消息 + 这里的续写消息
    //   toolCallSeen        一旦出现过 tool-call 块就不再续写：半个工具参数没法拼回去
    let recoveries = 0
    let recoveryIndexOffset = 0
    let visibleText = ''
    let continuationMessages = null
    let toolCallSeen = false
    let attemptBlocks = new Map()
    const buildBody = (stripImages) => buildRequestBody({
      model: modelOverride ?? options.model,
      messages: continuationMessages === null ? options.messages : [...options.messages, ...continuationMessages],
      system: options.system,
      tools: options.tools,
      maxTokens: maxTokensOverride ?? options.maxTokens ?? modelMeta.maxTokens,
      temperature: options.temperature,
      stop: options.stop,
      effort,
      stripImages,
      imageBudget: Math.round((config.imageBudgetMiB ?? 20) * 1024 * 1024),
      resolveImage: (block) => this.resolveImage(block, options.provider ?? config.provider.id, options.model, options.signal),
    })
    let body
    try {
      body = await buildBody(false)
    } catch (error) {
      if (error?.code === 'REQUEST_TOO_LARGE') {
        throw adapterError(
          `请求体约 ${(Number(error.bytes ?? 0) / 1048576).toFixed(1)} MiB，超过网关 64 MiB 上限（去掉图片后仍超）——请先压缩会话/删掉超大工具输出再试`,
          'CONTEXT_TOO_LARGE',
        )
      }
      throw error
    }
    // 网关嫌大时只允许「去掉全部图片重建」一次，避免无限循环。
    let strippedImages = false
    // 只有「输入 + 输出」超过窗口时才下调 max_tokens；上游报错精确修正只做一次。
    let tokenFitted = false

    // 前置校验：估算输入 + max_tokens 不能超过上下文窗口，否则上游直接 400。
    // 例：803884 输入 + 384000 输出 > 1048576 → 先把输出降到窗口内再发，省一次失败往返。
    const contextWindow = Number(modelMeta.contextWindow) || 0
    const wantedMax = maxTokensOverride ?? options.maxTokens ?? modelMeta.maxTokens
    if (contextWindow > 0 && Number.isFinite(wantedMax)) {
      const estimated = estimateInputTokens(body)
      if (estimated > contextWindow * 0.7) {
        this.logger?.info?.(`[opencode-go-pool] 上下文偏大：估算输入 ${estimated} / 窗口 ${contextWindow}（${Math.round(estimated / contextWindow * 100)}%）`)
      }
      const fitted = fitMaxTokens({ maxTokens: wantedMax, inputTokens: estimated, contextWindow })
      if (fitted > 0 && fitted < wantedMax) {
        maxTokensOverride = fitted
        body = await buildBody(false)
        this.logger?.warn?.(`[opencode-go-pool] 估算输入约 ${estimated} tokens，max_tokens 由 ${wantedMax} 下调到 ${fitted}（窗口 ${contextWindow}）`)
      }
    }

    const excluded = new Set()
    const attempts = Math.max(config.maxFailoverAttempts, 1)
    const startedAt = Date.now()
    const retryBackoffMs = typeof config.retryBackoffMs === 'number' && Number.isFinite(config.retryBackoffMs)
      ? Math.max(0, config.retryBackoffMs)
      : DEFAULT_RETRY_BACKOFF_MS
    let lastError
    let round = 0

    // 一轮 = 把 attempts 个账号各试一次。一轮全灭且是「限流/5xx/连接」这类可恢复错误时，
    // 退避后清空排除集再来一轮。
    //
    // 连接类错误（ECONNRESET / ConnectTimeout）**不设预算上限**：网络抖动是外部条件，
    // 与其在 30 秒后把整轮判死，不如一直重试到网络恢复；唯一的边界是调用方的 abort
    // （用户取消 / 会话被停）。退避封顶 2 秒，所以观感上就是「一直立即重试」。
    for (let step = 0; ; step += 1) {
      if (step > 0 && step % attempts === 0) {
        if (!isTransientFailure(lastError)) break
        const transport = lastError?.code === 'TRANSPORT'
        if (!transport) {
          if (Date.now() >= startedAt + RETRY_WINDOW_MS) break
          if (round + 1 >= MAX_ROUNDS) break
        }
        if (options.signal?.aborted) throw adapterError('request aborted by caller', 'ABORTED')
        round += 1
        const backoff = retryBackoffMs * 2 ** Math.min(round - 1, 4)
        const wait = transport
          ? Math.min(2000, Math.max(200, backoff))
          : Math.max(200, Math.min(startedAt + RETRY_WINDOW_MS - Date.now(), backoff))
        this.logger?.warn?.(`[opencode-go-pool] 本轮账号全部失败（${lastError?.code}），${wait}ms 后重试`)
        recordError({ kind: 'retry-round', sessionId: sessionId ?? null, code: lastError?.code, message: lastError?.message, waitMs: wait })
        await sleep(wait)
        excluded.clear()
      }
      if (options.signal?.aborted) throw adapterError('request aborted by caller', 'ABORTED')
      const pick = await this.pickAccount(config, sessionId, excluded)
      if (pick.account === undefined) {
        lastError = lastError ?? adapterError('没有可用账号（全部冷却或额度用尽）', 'QUOTA')
        break
      }
      // 还有没打满的号、但都在冷却：等过一小会儿仍没好 → 明确报错，绝不把请求发给已打满的号。
      if (pick.reason === 'cooldown-wait') {
        const waitMs = Math.max(0, (pick.cooldownUntil ?? Date.now()) - Date.now())
        lastError = adapterError(
          `账号池暂时都在冷却（最早约 ${Math.ceil(waitMs / 1000)} 秒后恢复），本次没有把请求发到已打满的账号上`,
          'RATE_LIMIT',
        )
        recordError({
          kind: 'give-up-cooldown',
          sessionId: sessionId ?? null,
          accountId: pick.account.id,
          waitMs,
          message: lastError.message,
        })
        break
      }
      const account = pick.account
      let key
      try {
        const resolved = await resolveAccountKey(this.ctx, account)
        key = resolved.key
      } catch (error) {
        excluded.add(account.id)
        this.state.setCooldown(account.id, Date.now() + AUTH_COOLDOWN_MS)
        lastError = adapterError(error instanceof Error ? error.message : String(error), 'AUTH')
        continue
      }

      const controller = new AbortController()
      const onAbort = () => controller.abort(options.signal?.reason)
      options.signal?.addEventListener('abort', onAbort, { once: true })
      const idle = () => controller.abort(new Error('idle timeout'))
      let emitted = false
      // 是否有真正的输出内容（usage / finish 不算）：content_filter 换模型只看这个。
      let emittedContent = false
      try {
        this.logger?.info?.(`[opencode-go-pool] ${sessionId ?? '(no-session)'} → ${account.label} [${pick.reason}]`)

        // 建连阶段失败（DNS/连接重置/代理）还没吐字 → 换号重来。
        let response
        try {
          response = await fetch(`${config.baseUrl}/chat/completions`, {
            method: 'POST',
            // 两个会话头同值：x-opencode-session 是网关的路由亲和 / prompt cache 分桶键
            // （缺了直接 400 MissingSessionID）；x-deepseek-harness-session-id 是 DSH 原生头，
            // OpenCode 用它把请求认成 DSH 客户端、走官方兼容路径。
            headers: inferenceRequestHeaders({
              apiKey: key,
              sessionId,
              fallbackSession: this.state.fallbackSession(),
            }),
            body: JSON.stringify(body),
            signal: controller.signal,
          })
        } catch (error) {
          if (options.signal?.aborted) throw adapterError('request aborted by caller', 'ABORTED')
          excluded.add(account.id)
          // 网络错误跟账号无关（同一台机器连同一个网关），所以**不冷却账号**：
          // 冷却它只会让后续请求无谓地绕开一个健康账号；本轮内靠 excluded 避开即可。
          const detail = describeError(error)
          lastError = adapterError(`账号 ${account.label} 连接失败（网络层，与额度无关）：${detail}`, 'TRANSPORT')
          recordError({
            kind: 'transport',
            sessionId: sessionId ?? null,
            accountId: account.id,
            cause: detail,
            message: lastError.message,
          })
          continue
        }

        if (!response.ok) {
          const text = await response.text().catch(() => '')
          // 上游明确算过 token：输入 + 输出超窗口。换号没用（同样的数字），
          // 按它给的真实输入量把 max_tokens 降到窗口内再发一次。
          if (response.status === 400 && !tokenFitted) {
            const budget = parseTokenBudgetError(text, Number(body?.max_tokens) || 0)
            if (budget !== undefined) {
              const allowed = fitMaxTokens({
                maxTokens: options.maxTokens ?? modelMeta.maxTokens,
                inputTokens: budget.inputTokens,
                contextWindow: budget.window,
              })
              if (allowed <= 0) {
                lastError = adapterError(
                  `会话输入已超出模型窗口（输入约 ${budget.inputTokens} tokens，窗口 ${budget.window} tokens）——插件不会替你删历史，请执行 /compact 压缩会话，或新开一个会话继续`,
                  'CONTEXT_TOO_LARGE',
                )
                recordError({
                  kind: 'context-overflow',
                  sessionId: sessionId ?? null,
                  accountId: account.id,
                  window: budget.window,
                  inputTokens: budget.inputTokens,
                  message: lastError.message,
                })
                break
              }
              tokenFitted = true
              maxTokensOverride = allowed
              body = await buildBody(strippedImages)
              lastError = adapterError(`输入 ${budget.inputTokens} tokens + 输出超过窗口，已把 max_tokens 降到 ${allowed} 重发`, 'TRANSPORT')
              this.logger?.warn?.(`[opencode-go-pool] token 超窗口（输入 ${budget.inputTokens} / 窗口 ${budget.window}），max_tokens 下调到 ${allowed} 后重发`)
              recordError({
                kind: 'fit-tokens',
                sessionId: sessionId ?? null,
                accountId: account.id,
                status: 400,
                window: budget.window,
                inputTokens: budget.inputTokens,
                maxTokens: allowed,
              })
              continue
            }
          }
          // 网关嫌请求体太大（HTTP 413 / Request bodies must be at most 64 MiB）：
          // 换号没用——同一个 body 还是一样的。去掉全部图片重建一次再发。
          const bodyTooLarge = response.status === 413
            || /Request bodies must be at most|context_length_exceeded|request body too large/i.test(text)
          if (bodyTooLarge && !strippedImages) {
            strippedImages = true
            body = await buildBody(true)
            // 记成 TRANSPORT 只是为了让轮次逻辑允许「马上重发」；跟账号无关，所以不排除、不冷却。
            lastError = adapterError(`请求体超过网关上限（HTTP ${response.status}），已去掉历史图片重试`, 'TRANSPORT')
            this.logger?.warn?.(`[opencode-go-pool] 请求体过大（HTTP ${response.status}），已去掉历史图片重建后重试`)
            recordError({
              kind: 'strip-images',
              sessionId: sessionId ?? null,
              accountId: account.id,
              status: response.status,
              message: text.slice(0, 200),
            })
            continue
          }
          const failure = await this.onFailure(account, response.status, text)
          excluded.add(account.id)
          lastError = failure.error
          recordError({
            kind: 'http',
            sessionId: sessionId ?? null,
            accountId: account.id,
            status: response.status,
            code: failure.code,
            snippet: text.slice(0, 400),
            message: failure.error.message,
          })
          // 请求本身非法（如 tool_calls 缺 tool 消息）：每个号都会同样拒绝，
          // 继续换号只会把健康账号一起打上冷却、并把真实原因埋在别的错误后面。
          if (failure.code === 'provider' || failure.code === 'model') break
          continue
        }

        const stream = translate(
          withIdleTimeout(parseSse(response), IDLE_TIMEOUT_MS, idle),
          (info) => this.record(account, info),
        )
        // 内容过滤（content_filter）：上游安全策略拒答。还没吐字时换一个模型重试
        // （不同上游模型的过滤尺度不同，换号没用——同一个模型在哪个号上都一样）。
        // 注意 usage 会先于 finish 到达，所以判断「有没有吐字」不能看 emitted，要看有没有内容块。
        let filteredFinish
        let pendingUsageChunk
        attemptBlocks = new Map()
        const indexOffset = recoveryIndexOffset
        for await (const rawChunk of stream) {
          // 续写请求的块序号接在已发出的块之后（translate 每次从 0 开始编号）。
          const chunk = indexOffset !== 0 && typeof rawChunk.index === 'number'
            ? { ...rawChunk, index: rawChunk.index + indexOffset }
            : rawChunk
          const isContent = chunk.type === 'block-start' || chunk.type === 'block-end'
            || chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta'
          if (chunk.type === 'usage' && !emittedContent) {
            pendingUsageChunk = chunk
            continue
          }
          if (pendingUsageChunk !== undefined && chunk.type !== 'usage') {
            yield pendingUsageChunk
            pendingUsageChunk = undefined
          }
          if (!emittedContent && chunk.type === 'finish' && chunk.reason?.kind === 'error'
            && String(chunk.reason.failure?.code ?? '').toUpperCase() === 'CONTENT_FILTER') {
            filteredFinish = chunk
            break
          }
          // 记录块状态：断流时好把开着的块补上 block-end，并把已吐正文留给续写请求。
          if (chunk.type === 'block-start') {
            attemptBlocks.set(chunk.index, { index: chunk.index, kind: chunk.blockType, text: '', closed: false })
            if (chunk.blockType === 'tool-call') toolCallSeen = true
          } else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
            const block = attemptBlocks.get(chunk.index)
            if (block !== undefined) block.text += chunk.text
            if (chunk.type === 'text-delta') visibleText += chunk.text
          } else if (chunk.type === 'tool-call-delta') {
            toolCallSeen = true
          } else if (chunk.type === 'block-end') {
            const block = attemptBlocks.get(chunk.index)
            if (block !== undefined) {
              block.closed = true
              if (typeof chunk.block?.text === 'string') block.text = chunk.block.text
            }
          }
          if (isContent) emittedContent = true
          emitted = true
          yield chunk
        }
        if (filteredFinish !== undefined) {
          const sameLimit = Math.max(0, Number(config.contentFilter?.sameModelRetries ?? 2))
          const currentModel = modelOverride ?? options.model
          recordError({
            kind: 'content-filter',
            sessionId: sessionId ?? null,
            accountId: account.id,
            model: currentModel,
            attempt: contentFilterSameRetries + 1,
            message: '上游返回 content_filter（未吐字）',
          })
          // 1) 先原样重发：实测同一份内容重发常常就过了，说明是网关瞬时误判。
          if (contentFilterSameRetries < sameLimit) {
            contentFilterSameRetries += 1
            lastError = adapterError(`内容过滤：同模型重试（${contentFilterSameRetries}/${sameLimit}）`, 'TRANSPORT')
            this.logger?.warn?.(`[opencode-go-pool] 账号 ${account.label} 返回 content_filter，同模型重试（${contentFilterSameRetries}/${sameLimit}）`)
            continue
          }
          // 2) 仍失败：换一个家族模型再试一次。
          if (config.contentFilter?.switchModel === true && !contentFilterSwitched) {
            const nextModel = pickContentFilterFallback(config.models, currentModel)
            if (nextModel !== undefined) {
              contentFilterSwitched = true
              modelOverride = nextModel
              body = await buildBody(strippedImages)
              lastError = adapterError(`内容过滤：换模型 ${nextModel} 重试`, 'TRANSPORT')
              this.logger?.warn?.(`[opencode-go-pool] content_filter 重试仍未过，换模型 ${nextModel} 再试一次`)
              recordError({
                kind: 'content-filter-switch',
                sessionId: sessionId ?? null,
                accountId: account.id,
                model: nextModel,
                message: '同模型重试后仍被过滤，换模型',
              })
              continue
            }
          }
          // 3) 都试过了：换成能看懂的说明再交给上层。
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                message: '上游内容过滤拦截（不是账号或额度问题，换号也没用）：本次请求被安全策略拒答。可以改写相关表述后重发，或在设置里换一个模型。',
                code: 'CONTENT_FILTER',
              },
            },
          }
          return
        }
        if (pendingUsageChunk !== undefined) yield pendingUsageChunk
        return
      } catch (error) {
        if (options.signal?.aborted) throw adapterError('request aborted by caller', 'ABORTED')
        // 已经开始吐字：不能整包重来（会重复输出），但可以「断点续写」。
        if (emitted) {
          const why = error instanceof Error ? error.message : String(error)
          // 只短暂避开这个号：下一轮换号重来，别立刻又撞上同一个坏连接。
          this.state.setCooldown(account.id, Date.now() + MID_STREAM_COOLDOWN_MS)
          // 自动续写：前提是还没开始吐 tool-call（半个工具参数没法拼回去）。
          //   - 已经吐了正文 → 把正文作为 assistant 前缀 + 续写指令发给模型，接着写；
          //   - 只吐了 reasoning / 什么都没吐 → 没有任何对用户可见的半截内容，直接整包重发。
          if (!toolCallSeen && recoveries < MAX_MIDSTREAM_RECOVERIES) {
            recoveries += 1
            // 把还开着的 text/reasoning 块正常收尾，避免上游在 DSH 里留下悬空块。
            for (const block of attemptBlocks.values()) {
              if (block.closed) continue
              yield {
                type: 'block-end',
                index: block.index,
                block: { type: block.kind === 'reasoning' ? 'reasoning' : 'text', text: block.text },
              }
              block.closed = true
            }
            for (const block of attemptBlocks.values()) recoveryIndexOffset = Math.max(recoveryIndexOffset, block.index + 1)
            // 注意：DSH 的消息块是数组形状（{type:'text',text}），字符串 content 会被序列化成空串。
            continuationMessages = visibleText.trim() === ''
              ? null
              : [
                  { role: 'assistant', content: [{ type: 'text', text: visibleText }] },
                  { role: 'user', content: [{ type: 'text', text: CONTINUE_PROMPT }] },
                ]
            const mode = continuationMessages === null ? '整包重发' : `带已输出 ${visibleText.length} 字续写`
            // 续写消息变了（或模型/上下文变了）必须重建请求体，不能复用上一轮的 body。
            body = await buildBody(strippedImages)
            this.logger?.warn?.(`[opencode-go-pool] 账号 ${account.label} 流中断（${why}），自动恢复（${recoveries}/${MAX_MIDSTREAM_RECOVERIES}）：${mode}`)
            recordError({
              kind: 'stream-resume',
              sessionId: sessionId ?? null,
              accountId: account.id,
              attempt: recoveries,
              visibleChars: visibleText.length,
              message: `流中断（${why}），${mode}`,
            })
            lastError = adapterError(`流中断，自动恢复（${recoveries}/${MAX_MIDSTREAM_RECOVERIES}）`, 'TRANSPORT')
            continue
          }
          const midwayError = adapterError(`账号 ${account.label} 流中断：${why}`, 'TRANSPORT')
          recordError({ kind: 'stream-midway', sessionId: sessionId ?? null, accountId: account.id, message: midwayError.message })
          throw midwayError
        }
        excluded.add(account.id)
        lastError = adapterError(
          `账号 ${account.label} 流失败：${error instanceof Error ? error.message : String(error)}`,
          'TRANSPORT',
        )
        recordError({ kind: 'stream', sessionId: sessionId ?? null, accountId: account.id, message: lastError.message })
        continue
      } finally {
        options.signal?.removeEventListener('abort', onAbort)
      }
    }

    const giveUp = lastError ?? adapterError('OpenCode Go 请求失败', 'PROVIDER_ERROR')
    recordError({ kind: 'give-up', sessionId: sessionId ?? null, code: giveUp.code, message: giveUp.message })
    throw giveUp
  }
}
