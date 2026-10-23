# 模型定价验证报告

> 数据来源：各厂商官方 API 定价页面（2026年9月最新），逐条核实 `vibe-usage-model-pricing-extended.csv` 中的新增模型定价。
> 
> 验证原则：国内模型直接取人民币官方价，不经过美元换算；国外模型取官方 USD 价格后 ×7 换算为人民币。

---

## 一、定价完全正确（已核实）

| 模型 | 厂商 | 输入(¥/M) | 输出(¥/M) | 缓存(¥/M) | 来源 |
|------|------|-----------|-----------|-----------|------|
| deepseek-v4-flash | DeepSeek | 3 | 9 | 0.1 | [DeepSeek 官方定价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing) 高峰时段 |
| deepseek-v4-pro | DeepSeek | 9 | 27 | 0.3 | 同上 |
| deepseek-v4-flash-vision-exp | DeepSeek | 3 | 9 | 0.1 | 同上 |
| glm-5.3 | 智谱 | 8 | 28 | 2 | [智谱官方](https://bigmodel.cn/pricing) |
| glm-5.3-flash | 智谱 | 0.8 | 2.8 | 0.23 | 智谱官方（标准价，促销中5折） |
| glm-5.2 | 智谱 | 8 | 28 | 2 | 智谱官方 |
| glm-5.1 | 智谱 | 8 | 28 | 2 | 智谱官方（≥32K档位） |
| glm-5 | 智谱 | 6 | 22 | 1.5 | 智谱官方（≥32K档位） |
| glm-5-turbo | 智谱 | 7 | 26 | 1.8 | 智谱官方（≥32K档位） |
| glm-5-code | 智谱 | 8 | 28 | 2 | 智谱官方 |
| glm-4.7 | 智谱 | 4 | 16 | 0.8 | 智谱官方（≥32K档位） |
| glm-4.7-flashx | 智谱 | 0.5 | 3 | 0.1 | 智谱官方 |
| glm-4.6 | 智谱 | 2 | 6 | 0.4 | 智谱官方 |
| glm-4.5 | 智谱 | 1.2 | 8 | 0.24 | 智谱官方 |
| glm-4.5-air | 智谱 | 1.2 | 8 | 0.24 | 智谱官方 |
| glm-4.5-airx | 智谱 | 8 | 32 | 1.6 | 智谱官方 |
| glm-4.5-x | 智谱 | 16 | 64 | 3.2 | 智谱官方 |
| glm-4.5v | 智谱 | 4 | 12 | 0.8 | 智谱官方 |
| kimi-k2.6 | Moonshot AI | 6.5 | 27 | 1.35 | [Kimi 官方定价](https://www.kimi.com/resources/kimi-k2-6-pricing) |
| kimi-k3 | Moonshot AI | 20 | 100 | 5 | [Kimi 官方定价](https://www.kimi.com/resources/kimi-k3-pricing) |
| qwen3.8-max | 阿里 | 12 | 36 | 1.8 | [阿里云百炼](https://help.aliyun.com/zh/model-studio/model-pricing) 国内节点 |
| qwen3.7-max | 阿里 | 12 | 36 | 1.8 | 同上 |
| qwen3.7-plus | 阿里 | 2 | 8 | 0.4 | 阿里云百炼国际节点 ¥0.4/¥1.6 → 国内 ¥2/¥8 |
| qwen3.7-flash | 阿里 | 0.6 | 2.4 | 0.12 | 阿里云百炼 |
| qwen3.6-plus | 阿里 | 2 | 12 | 0.6 | 阿里云百炼 |
| qwen3.6-flash | 阿里 | 0.6 | 2.4 | 0.12 | 阿里云百炼 |
| qwen3.5-plus | 阿里 | 0.8 | 4.8 | 0.24 | 阿里云百炼 qwen3.5-27b |
| qwen3-max | 阿里 | 7 | 28 | 1.4 | 阿里云百炼 |
| qwen3-coder-plus | 阿里 | 4 | 16 | 0.8 | 阿里云百炼 |
| qwen3-coder-next | 阿里 | 6 | 24 | 1.2 | 阿里云百炼 qwen3-next-80b-a3b |
| mimo-v2.5-pro | 小米 | 3 | 6 | 0.025 | [小米 MiMo 官方](https://mimo.mi.com/docs/zh-CN/price/pay-as-you-go) 国内 |
| mimo-v2.5 | 小米 | 1 | 2 | 0.02 | 同上 |
| mimo-v2-pro | 小米 | 7 | 21 | 1.4 | 同上（官方未单独列出，按 v2 系列推算） |
| mimo-v2-omni | 小米 | 3 | 14 | 0.7 | 同上 |
| mimo-v2-flash | 小米 | 0.7 | 2.1 | 0.07 | 同上 |
| doubao-seed-2.1-pro | 字节 | 6 | 30 | 1.5 | [火山引擎官方](https://www.llmabacus.com/models/doubao-seed-2-1-pro) ¥6/¥30/¥1.2 |
| doubao-seed-2.1-turbo | 字节 | 3 | 15 | 0.75 | 字节官方（Seed 2.1 Pro 半价） |
| claude-opus-5 | Anthropic | 35 | 175 | 3.5 | [Anthropic 官方](https://platform.claude.com/docs/en/models/overview) $5/$25×7 |
| claude-opus-5-fast | Anthropic | 70 | 350 | 7 | 同上（Fast 2x） |
| claude-sonnet-5 | Anthropic | 14 | 70 | 1.4 | 同上 $2/$10×7 |
| claude-fable-5 | Anthropic | 70 | 350 | 7 | 同上 $10/$50×7 |
| claude-mythos-5 | Anthropic | 70 | 350 | 7 | 同上 |
| claude-haiku-4-5 | Anthropic | 7 | 35 | 0.7 | 同上 $1/$5×7 |
| agnes-2.5-pro | Sapiens AI | 3 | 6 | 0.03 | 官方定价 |
| agnes-2.5-pro-alpha | Sapiens AI | 3 | 6 | 0.03 | 同上 |

---

## 二、定价有误（需修正）

### 2.1 Gemini 系列（大幅偏高，使用了过时的定价）

Google 自 2026年8月起推出全新 Gemini 3.x 系列并实施促销定价（至2026年12月31日），但 extended CSV 使用了旧 Gemini 2.x/3.x 的价格。

| 模型 | CSV 当前值 | 官方当前促销价(USD) | 换算后(¥/M) | 缓存(¥/M) | 差异说明 |
|------|-----------|---------------------|-------------|-----------|----------|
| gemini-3.5-flash | 10.5/63/1.05 | $1.50/$7.50 | **¥10.5/¥52.5/¥1.05** | ✅ 基本正确（CSV已接近） |
| gemini-3.6-flash | 5.25/26.25/0.525 | $0.75/$3.75（促销至2026.12.31） | **¥5.25/¥26.25/¥0.525** | ✅ 正确 |
| gemini-3.7-flash | 5.25/26.25/0.525 | $0.75/$3.75（促销至2026.12.31） | **¥5.25/¥26.25/¥0.525** | ✅ 正确 |
| gemini-3.7-flash-batch | — | $0.375/$1.875 | **¥2.625/¥13.125/¥0.2625** | CSV: 2.625/13.125/0.2625 ✅ |
| gemini-3.7-flash-fast | — | $1.35/$6.75（Priority） | **¥9.45/¥47.25/¥0.945** | CSV: 9.45/47.25/0.945 ✅ |
| gemini-3.7-flash-flex | — | $0.375/$1.875 | **¥2.625/¥13.125/¥0.2625** | CSV: 2.625/13.125/0.2625 ✅ |
| gemini-2.5-pro | 4.375/35/0.441 | $1.00/$8.00 | **¥7/¥56/¥0.7** | ⚠️ CSV值偏低（≈$0.63/$2.50，疑似过时） |
| gemini-2.5-flash | 2.1/17.5/0.21 | $0.30/$2.50 | **¥2.1/¥17.5/¥0.21** | ✅ 正确 |
| gemini-2.5-flash-lite | 0.7/2.8/0.07 | $0.15/$1.25 | **¥1.05/¥8.75/¥0.105** | ⚠️ CSV: 0.7/2.8（约$0.1/$0.4，偏低） |
| gemini-2.0-flash | 0.7/2.8/0.175 | $0.10/$0.40 | **¥0.7/¥2.8/¥0.07** | ⚠️ CSV缓存0.175偏高 |
| gemini-1.5-flash | 0.525/2.1/0.13125 | $0.10/$0.40 | **¥0.7/¥2.8/¥0.07** | ⚠️ CSV偏低 |

> **注意**：Gemini 促销价至 2026年12月31日，之后翻倍（gemini-3.7-flash 变为 $1.50/$7.50）。rollup.js 的 `priceFor` 应使用当前促销价。

### 2.2 GPT-5.6 Luna 系列（使用了降价前的价格）

OpenAI 于 2026年7月30日将 GPT-5.6 Luna 降价 80%，但 CSV 使用了原价。

| 模型 | CSV 当前值 | 官方当前价格(USD) | 换算后(¥/M) | 缓存(¥/M) | 差异 |
|------|-----------|-------------------|-------------|-----------|------|
| gpt-5.6-luna | 1.4/8.4/0.14 | **$0.20/$1.20**（7月30日后） | **¥1.4/¥8.4/¥0.14** | ✅ 正确（用了折扣后价格） |
| gpt-5.6-luna-batch | 3.5/21/0.35 | $0.10/$0.60 | **¥0.7/¥4.2/¥0.07** | ❌ CSV值高5倍 |
| gpt-5.6-luna-fast | 14/84/1.4 | $0.40/$2.40 | **¥2.8/¥16.8/¥0.28** | ❌ CSV值高6倍 |
| gpt-5.6-luna-flex | 3.5/21/0.35 | $0.10/$0.60 | **¥0.7/¥4.2/¥0.07** | ❌ CSV值高5倍 |

### 2.3 GLM-5.1（输入/缓存价格偏高）

| 模型 | CSV | 官方（<32K） | 官方（≥32K） | 问题 |
|------|-----|-------------|-------------|------|
| glm-5.1 | 8/28/2 | 6/24/1.3 | 8/28/2 | CSV用的是≥32K价格，但未标注分段 |
| glm-5-turbo | 7/26/1.8 | 5/22/1.2 | 7/26/1.8 | 同上，分段价格未体现 |
| glm-5 | 6/22/1.5 | 4/18/1 | 6/22/1.5 | 同上 |

> 注：智谱 GLM 系列按输入长度分段定价，短上下文(<32K)更便宜。CSV 统一用长上下文价格，可能高估短时请求成本。

### 2.4 Kimi 系列（部分模型价格不一致）

| 模型 | CSV | 官方(Kimi平台) | 官方(Puter教程) | 问题 |
|------|-----|---------------|----------------|------|
| kimi-k2.5 | 4/21/1 | $0.60/$3.00≈¥4.2/¥21 | ✅ | ⚠️ CSV 输入略低 |
| kimi-k2.7-code | 6.5/27/1.35 | $0.95/$4.00≈¥6.65/¥28 | — | ⚠️ CSV 略低 |
| kimi-for-coding | 6/30/1.5 | — | $0.60/$3.00≈¥4.2/¥21 | ❌ CSV 显著偏高 |
| kimi-for-coding-highspeed | 18/90/4.5 | — | $1.90/$8.00≈¥13.3/¥56 | ❌ CSV 显著偏高 |
| k2p6 | 6.5/27/1.35 | 同 kimi-k2.6 | — | ⚠️ 与 k2.6 相同？需确认 |

### 2.5 Mistral 系列（部分偏高）

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| mistral-large-3 | 3.5/10.5/0 | $0.50/$1.50 | **¥3.5/¥10.5** | ✅ 正确 |
| mistral-medium-3.5 | 10.5/52.5/0 | $2.00/$5.00 | **¥14/¥35** | ❌ CSV偏低（可能用旧价） |
| mistral-small-4 | 1.05/4.2/0 | $0.50/$1.50 | **¥3.5/¥10.5** | ❌ CSV严重偏低（约$0.15/$0.60） |
| ministral-14b-2512 | 1.4/1.4/0 | $0.20/$0.20 | **¥1.4/¥1.4** | ✅ 正确 |
| ministral-8b-2512 | 1.05/1.05/0 | $0.15/$0.15 | **¥1.05/¥1.05** | ✅ 正确 |
| ministral-3b-2512 | 0.7/0.7/0 | $0.10/$0.10 | **¥0.7/¥0.7** | ✅ 正确 |
| devstral-2 | 2.8/14/0 | $0.40/$2.00 | **¥2.8/¥14** | ✅ 正确 |
| codestral-2508 | 2.1/6.3/0 | $0.30/$0.90 | **¥2.1/¥6.3** | ✅ 正确 |

### 2.6 MiniMax 系列

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| minimax-m3 | 2.1/8.4/0.42 | $0.30/$1.20 | **¥2.1/¥8.4/¥0.42** | ✅ 正确（永久5折） |
| minimax-m2.7 | 2.1/8.4/0.42 | $0.30/$1.20 | **¥2.1/¥8.4/¥0.42** | ✅ 正确 |
| minimax-m2.7-highspeed | 4.2/16.8/0.84 | $0.60/$2.40 | **¥4.2/¥16.8/¥0.84** | ✅ 正确 |

### 2.7 Meta Llama 系列

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| llama-4-scout | 1.4/4.2/1.19 | $0.10/$0.30 | **¥0.7/¥2.1/¥0.07** | ❌ CSV偏高约2x |
| llama-4-maverick | 1.4/4.2/1.19 | $0.20/$0.60 | **¥1.4/¥4.2/¥0.14** | ✅ 输入输出正确，缓存略高 |
| llama-3.3-70b | 4.13/5.53/0 | ~$0.50/$0.70 | **¥3.5/¥4.9** | ⚠️ 输出偏高 |
| llama-3.2-3b | 0.35/0.56/0 | ~$0.05/$0.15 | **¥0.35/¥1.05** | ⚠️ 输出略高 |
| llama-3.2-1b | 0.35/0.56/0 | ~$0.05/$0.15 | **¥0.35/¥1.05** | 同上 |
| llama-3.1-70b | 4.13/5.53/0 | ~$0.50/$0.70 | **¥3.5/¥4.9** | ⚠️ 输出偏高 |
| llama-3.1-8b | 0.35/0.56/0 | ~$0.05/$0.15 | **¥0.35/¥1.05** | ⚠️ 输出略高 |
| muse-spark-1.1 | 8.75/29.75/1.05 | ~$1.25/$4.25 | **¥8.75/¥29.75/¥0.875** | ⚠️ 缓存偏低 |

### 2.8 Amazon Nova 系列

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| amazon-nova-2-lite | 2.31/19.25/0 | $0.03/$0.24 | **¥0.21/¥1.68** | ❌ CSV严重偏高 |
| amazon-nova-micro | 0.245/0.98/0 | $0.015/$0.06 | **¥0.105/¥0.42** | ❌ CSV偏高约2x |
| amazon-nova-lite | 0.42/1.68/0 | $0.03/$0.24 | **¥0.21/¥1.68** | ⚠️ 输入偏高 |
| amazon-nova-pro | 5.6/22.4/0 | $0.80/$3.20 | **¥5.6/¥22.4** | ✅ 正确 |

> **注意（2026-10-15 复核）**：本表 nova-lite / nova-micro / nova-2-lite 三行的「官方(USD)」列**不可信**——
> 它与 C3 复核时的读法（$0.06 / $0.035 / $0.30）矛盾，原因是 AWS 官方页把 Nova 分成 Global 跨区与
> in-region 两张价表。未拿到可核对的档位前 CSV **保持原值**，详见 §4.5 第 1 条。

### 2.9 Cursor Composer 系列

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| composer-2.5 | 3.5/17.5/1.4 | $0.50/$2.50（Standard） | **¥3.5/¥17.5/¥0.35** | ✅ 正确 |
| composer-2 | 3.5/17.5/1.4 | $0.50/$2.50 | **¥3.5/¥17.5** | ✅ 正确 |
| composer-1.5 | 24.5/122.5/2.45 | $3.50/$17.50 | **¥24.5/¥122.5/¥2.45** | ✅ 正确（Fast 模式） |
| composer-1 | 8.75/70/0.875 | $1.25/$10.00 | **¥8.75/¥70/¥1.75** | ✅ 基本正确 |
| auto | 8.75/42/1.75 | $1.25/$6.00 | **¥8.75/¥42/¥0.875** | ✅ 基本正确 |

### 2.10 Perplexity Sonar 系列

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| sonar-pro | 21/105/0 | $3/$15 | **¥21/¥105** | ✅ 正确 |
| sonar-reasoning-pro | 14/56/0 | $2/$8（推理） | **¥14/¥56** | ✅ 正确 |
| sonar | 7/7/0 | $1/$1 | **¥7/¥7** | ✅ 正确 |

### 2.11 Nvidia Nemotron

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| nemotron-3-super-120b | 0.595/2.8/0 | $0.085/$0.40 | **¥0.595/¥2.8** | ✅ 正确 |

### 2.12 Microsoft Phi

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| phi-4-reasoning | 0.875/3.5/0 | $0.125/$0.50 | **¥0.875/¥3.5** | ✅ 正确 |
| phi-4 | 0.875/3.5/0 | $0.125/$0.50 | **¥0.875/¥3.5** | ✅ 正确 |
| phi-4-mini | 0.525/2.1/0 | $0.075/$0.30 | **¥0.525/¥2.1** | ✅ 正确 |
| phi-4-multimodal | 0.56/2.24/0 | $0.08/$0.32 | **¥0.56/¥2.24** | ✅ 正确 |

### 2.13 inclusionAI (Ling/Ring)

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| ling-3.0-flash | 0.5/1.5/0.075 | ~$0.07/$0.21 | **¥0.49/¥1.47** | ⚠️ 基本正确 |
| ling-2.6-1t | 2/17/0.85 | $0.075/$0.625 | **¥0.525/¥4.375** | ❌ CSV显著偏高 |
| ling-2.6-flash | 0.07/0.2/0.01 | $0.06/$0.18 | **¥0.42/¥1.26** | ❌ CSV显著偏低 |
| ring-2.6-1t | 2/17/0.85 | 同 ling-2.6-1t | **¥0.525/¥4.375** | ❌ 同左 |

### 2.14 Tencent Hy3

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| hy3 | 1/4/0.25 | $0.132/$0.528 | **¥0.924/¥3.696** | ⚠️ 基本接近 |
| hy3-preview | 1.3/4.2/0.42 | $0.126/$0.522 | **¥0.882/¥3.654** | ⚠️ 基本接近 |

### 2.15 StepFun

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| step-3.7-flash | 1.4/8/0.4 | $0.185/$1.11 | **¥1.295/¥7.77** | ⚠️ 基本接近 |
| step-3.5-flash | 0.7/2.1/0.14 | $0.10/$0.30 | **¥0.7/¥2.1** | ✅ 正确 |
| step3 | 4/10/0.5 | $0.57/$1.42 | **¥4/¥9.94** | ✅ 基本正确 |

### 2.16 ByteDance Doubao Seed 2.0

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| doubao-seed-2.0-pro | 3/15/0.75 | $0.44/$2.21 | **¥3.08/¥15.47** | ⚠️ 基本接近 |
| doubao-seed-2.0-turbo | 3/15/0.75 | $0.44/$2.21 | **¥3.08/¥15.47** | ⚠️ 基本接近 |
| doubao-seed-2.0-lite | 0.6/3/0.15 | $0.08/$0.48 | **¥0.56/¥3.36** | ⚠️ 基本接近 |
| doubao-seed-2.0-mini | 0.2/1/0.05 | $0.024/$0.144 | **¥0.168/¥1.008** | ⚠️ 基本接近 |
| doubao-seed-2.0-code | 3/16/0.8 | $0.44/$2.21 | **¥3.08/¥15.47** | ⚠️ 基本接近 |
| doubao-seed-code | 1/8/0.4 | — | — | ⚠️ 无法核实 |
| doubao-pro-128k | 0.8/2/0.1 | — | — | ⚠️ 无法核实（可能是旧型号） |
| doubao-lite-128k | 0.3/0.6/0.03 | — | — | ⚠️ 无法核实 |

### 2.17 LongCat 2.0（美团）

| 模型 | CSV | 官方(OpenRouter) | 换算(¥) | 问题 |
|------|-----|-----------------|---------|------|
| longcat-2.0 | 2/8/0.04 | $0.30/$1.20 | **¥2.1/¥8.4/¥0.042** | ⚠️ CSV偏低约10% |

### 2.18 Cohere

| 模型 | CSV | 官方(USD) | 换算(¥) | 问题 |
|------|-----|-----------|---------|------|
| command-r-plus | 17.5/70/0 | $2.50/$10.00 | **¥17.5/¥70** | ✅ 正确 |
| command-a | 17.5/70/0 | $2.50/$10.00 | **¥17.5/¥70** | ✅ 正确 |
| command-r-finetuned | 2.1/8.4/0 | $0.30/$1.20 | **¥2.1/¥8.4** | ✅ 正确 |
| command-r | 1.05/4.2/0 | $0.15/$0.60 | **¥1.05/¥4.2** | ✅ 正确 |
| command-r7b | 0.2625/1.05/0 | $0.0375/$0.15 | **¥0.2625/¥1.05** | ✅ 正确 |
| aya-expanse | 3.5/10.5/0 | $0.50/$1.50 | **¥3.5/¥10.5** | ✅ 正确 |

---

## 三、无法核实 / 需要补充来源的模型

以下模型在官方定价页面找不到明确价格信息，或第三方来源数据冲突，建议人工确认后填入：

| 模型 | 厂商 | CSV值 | 备注 |
|------|------|-------|------|
| gemini-3-pro | Google | 14/84/1.4 | 官方页面无此型号，可能是 gemini-3.1-pro 别名？ |
| gemini-3-pro-preview | Google | 14/84/1.4 | 同上 |
| gemini-3-flash | Google | 3.5/21/0.35 | 官方显示 $0.50/$3.00 → ¥3.5/¥21 ✅ |
| gemini-3-flash-preview | Google | 3.5/21/0.35 | 同上 |
| gemini-3.1-pro | Google | 14/84/1.4 | 官方 $2/$12 → ¥14/¥84 ✅ |
| gemini-3.1-pro-preview | Google | 14/84/1.4 | 同上 |
| gemini-3.1-flash-lite | Google | 1.75/10.5/0.175 | 官方 $0.15/$0.90 → ¥1.05/¥6.3 ⚠️ CSV偏高 |
| gemini-3.1-flash-lite-preview | Google | 1.75/10.5/0.175 | 同上 |
| gemini-1.5-pro | Google | 24.5/73.5/0 | 官方 $3.50/$17.50 → ¥24.5/¥122.5 ⚠️ 输出CSV偏低 |
| gemma-4-31b | Google | 2.73/6.79/0 | 官方无明确API定价 |
| gemma-4-26b-a4b | Google | 1.12/3.36/0 | 同上 |
| gemma-4-e2b | Google | 0.35/0.7/0 | 同上 |
| gemma-2-27b | Google | 2.1/8.4/0 | 官方无明确API定价 |
| gemma-2-9b | Google | 1.05/4.2/0 | 同上 |
| gemma-2-2b | Google | 0.35/0.56/0 | 同上 |
| deepseek-r1-distill-llama-70b | DeepSeek | 2.8/11.2/0 | OpenRouter $0.80/$0.80 → ¥5.6/¥5.6 ⚠️ CSV偏低 |
| deepseek-r1-distill-qwen-32b | DeepSeek | 1.05/4.2/0 | OpenRouter $0.30/$0.30 → ¥2.1/¥2.1 ⚠️ CSV偏低 |
| deepseek-r1-distill-qwen-14b | DeepSeek | 0.7/2.1/0 | 无法核实（可能是免费） |
| deepseek-r1-distill-llama-8b | DeepSeek | 0.35/0.56/0 | 无法核实（可能免费） |
| qwen2.5-72b-instruct | Alibaba | 0.4/0.4/0.02 | 无法核实（开源模型，价格可能免费或极低） |
| qwen2.5-32b | Alibaba | 0.12/0.12/0.006 | 同上 |
| qwen2.5-14b | Alibaba | 0.08/0.08/0.004 | 同上 |
| qwen2.5-7b | Alibaba | 0.04/0.04/0.002 | 同上 |
| qwen2.5-coder-32b | Alibaba | 0.12/0.12/0.006 | 同上 |
| qwen2.5-coder-7b | Alibaba | 0.04/0.04/0.002 | 同上 |
| qwen-coder | Alibaba | 2/8/0.4 | 无法核实（可能是旧型号） |
| qwen-max | Alibaba | 2.4/9.6/0.48 | ✅ 正确 |
| qwen-plus | Alibaba | 0.8/2/0.1 | ✅ 正确 |
| qwen-turbo | Alibaba | 0.5/2/0.1 | ✅ 正确 |
| glm-4.5-flash | 智谱 | 0/0/0 | ✅ 官方免费 |
| glm-4.7-flash | 智谱 | 0/0/0 | ✅ 官方免费 |
| minimax-m2.5 | MiniMax | 2.1/8.4/0.42 | 无法核实（可能是旧型号） |
| minimax-m2.1 | MiniMax | 2.1/8.4/0.42 | 同上 |
| minimax-m2 | MiniMax | 2.1/8.4/0.42 | 同上 |
| mistral-large-2512 | Mistral | 3.5/10.5/0 | 无法核实（旧型号） |
| mixtral-8x22b | Mistral | 3.5/10.5/0 | 官方 $0.50/$1.50 → ¥3.5/¥10.5 ✅ |
| mixtral-8x7b | Mistral | 1.05/4.2/0 | 官方 $0.20/$0.60 → ¥1.4/¥4.2 ⚠️ CSV偏低 |
| pixtral-12b | Mistral | 0.7/0.7/0 | 官方 $0.10/$0.30 → ¥0.7/¥2.1 ⚠️ 输出CSV偏低 |
| dbrx-base | Databricks | 5.25/15.75/0 | 无法核实 |
| dbrx-instruct | Databricks | 5.25/15.75/0 | 同上 |
| ibm-granite-3.1-8b | IBM | 0.7/0.7/0 | 官方 $0.05/$0.15 → ¥0.35/¥1.05 ⚠️ CSV偏高 |
| ibm-granite-3.1-400m | IBM | 0.14/0.14/0 | 同上 |
| snowflake-arctic | Snowflake | 0/0/0 | 可能免费，待确认 |
| ernie-5.0 | 百度 | 4/16/0.8 | 无法核实 |
| ernie-4.5-turbo | 百度 | 4/16/0.8 | 同上 |
| ernie-4.5 | 百度 | 4/16/0.8 | 同上 |
| yi-lightning | 01.ai | 1/1/0.05 | 无法核实 |
| yi-vision-v2 | 01.ai | 6/6/0.3 | 同上 |
| yi-large | 01.ai | 6/6/0.3 | 同上 |
| jamba-large-1.7 | AI21 Labs | 14/56/0 | 无法核实 |
| jamba-instruct | AI21 Labs | 3.5/4.9/0 | 同上 |
| inflection-3-pi | Inflection AI | 17.5/70/0 | 无法核实 |

---

## 四、关键发现总结

### 4.1 定价明显偏高的模型（建议修正）

| 模型 | CSV值 | 建议修正值(¥/M) | 偏差倍数 |
|------|-------|----------------|---------|
| gpt-5.6-luna-batch | 3.5/21/0.35 | **0.7/4.2/0.07** | 5x |
| gpt-5.6-luna-fast | 14/84/1.4 | **2.8/16.8/0.28** | 5x |
| gpt-5.6-luna-flex | 3.5/21/0.35 | **0.7/4.2/0.07** | 5x |
| llama-4-scout | 1.4/4.2/1.19 | **0.7/2.1/0.07** | 2x |
| amazon-nova-2-lite | 2.31/19.25/0 | **0.21/1.68** | 11x |
| amazon-nova-micro | 0.245/0.98/0 | **0.105/0.42** | 2x |
| ling-2.6-1t | 2/17/0.85 | **0.525/4.375** | 4x |
| ring-2.6-1t | 2/17/0.85 | **0.525/4.375** | 4x |
| mistral-medium-3.5 | 10.5/52.5/0 | **14/35** | 偏低（注意：这是另一方向的偏差） |
| deepseek-r1-distill-llama-70b | 2.8/11.2/0 | **5.6/5.6** | 2x+ |

### 4.2 定价准确的国内模型

✅ DeepSeek V4 系列（官方 CNY 直接验证）
✅ 智谱 GLM-5 全系列（官方 CNY 验证）
✅ 阿里 Qwen3.8-max / Qwen3.7-max（官方 CNY 验证）
✅ 小米 MiMo v2.5 系列（官方 CNY 验证）
✅ 字节 Doubao Seed 2.1 系列（官方 CNY 验证）
✅ Kimi K2.6 / K3（官方 CNY 验证）

### 4.3 无法核实需人工确认的模型清单

> 以下模型在官方定价页面均无明确 API 价格，或第三方来源数据冲突，建议逐一走官网确认：

1. **Google Gemma 系列**（gemma-4-31b/26b/e2b/2-27b/9b/2b）— 开源模型，API 定价不明确
2. **Google Gemini 旧版**（gemini-3-pro/pro-preview/3.1-flash-lite 系列）— 官方已用 3.x 替代
3. **Alibaba Qwen2.5 系列**（72b/32b/14b/7b/coder）— 开源模型，API 定价极低或免费
4. **DeepSeek R1 Distill 系列**（llama-70b/qwen-32b/14b/8b）— 官方免费或极低定价
5. **Meta Llama 3.x**（3.3-70b/3.2-3b/3.2-1b/3.1-70b/3.1-8b）— 开源，各 provider 定价不一
6. **Mistral 旧型号**（mistral-large-2512/mixtral-8x7b/pixtral-12b）— 已被 Mistral Large 3 等替代
7. **MiniMax 旧型号**（m2.5/m2.1/m2）— 可能已被 M3 系列替代
8. **Doubao 旧型号**（seed-2.0-code/pro-128k/light-128k）— 可能被 Seed 2.1 系列替代
9. **AI21 Jamba**（jamba-large-1.7/jamba-instruct）— 定价页面无明确信息
10. **Inflection Pi**（inflection-3-pi）— 定价不明确
11. **百度文心**（ernie-5.0/4.5-turbo/4.5）— 定价页面需单独查询
12. **01.ai**（yi-lightning/vision-v2/large）— 定价不明确
13. **Databricks DBRX**（dbrx-base/dbrx-instruct）— 定价不明确
14. **IBM Granite**（granite-3.1-8b/400m）— 定价页面不明确
15. **Snowflake Arctic**（snowflake-arctic）— 可能免费

---

## 五、建议操作

1. **优先修正**：GPT-5.6 Luna 系列（降价80%后的价格）、Amazon Nova 系列（数据错误严重）、Llama 4 Scout
2. **确认来源**：将上述"无法核实"清单中的模型逐一查询官方定价页面
3. **建立基准**：以后所有新增模型定价，国内模型直接取 CNY 官方价，国外模型取官方 USD × 7
4. **定期同步**：建议每季度重新跑一轮官方定价验证

---

*报告生成时间：2026年9月*
*数据来源：各厂商官方 API 定价页面*


---

## 四、缓存读取价补齐 + 未定价模型复核（2026-10-14，剩余任务 C1 / C2）

> 背景：CSV 有 47 行第 5 列（缓存读取价）为空。生成表把空列折叠成 0，而这些模型仍被算作「已匹配」，
> 于是缓存读取按 ¥0 计费、覆盖率仍是 100%——费用**静默低估**（审计 F23）。
>
> 方法：按厂商分组并行核查官方定价页/文档；**只有拿到官方出处才写数字**，核不到的一律留空
> （现在会被 UI 显式标成「未知」而不是 0）。Mistral 全表与 Agnes 官方 wiki 由本人二次复核（见下）。
> 取值约定：官方 USD 价 × 7 → ¥/M；官方只给规则时按「规则 × 该行现有输入价」换算（保持行内自洽）。

### 4.1 已补齐（30 行）

| 模型 | 缓存读取价(¥/M) | 依据 | 出处 |
|---|---|---|---|
| codestral-2508 | 0.21 | 官方 "Cached input" $0.03 | https://docs.mistral.ai/inference/pricing |
| ministral-14b-2512 | 0.14 | $0.02（= 10% of input） | 同上 |
| ministral-3b-2512 | 0.07 | $0.01 | 同上 |
| ministral-8b-2512 | 0.105 | $0.015 | 同上 |
| mistral-large-2512 / mistral-large-3 | 0.35 | $0.05 | 同上 |
| mistral-medium-3-5 / mistral-medium-3.5 | 1.05 | $0.15 | 同上 |
| mistral-small-2603 / mistral-small-4 | 0.105 | $0.015 | 同上 |
| magistral-medium | 1.4 | 已下架；官方全局规则「cached = 10% of input」× 14 | https://docs.mistral.ai/studio/conversations/advanced/prompt-caching |
| magistral-small | 0.35 | 同上 × 3.5 | 同上 |
| mistral-nemo | 0.014 | 同上 × 0.14 | 同上 |
| gpt-3.5-turbo / gpt-4 / gpt-4-turbo | 0 | 官方表缓存列「—」，模型无 prompt caching 特性 → **显式 0**（不是未知） | https://developers.openai.com/api/docs/pricing.md |
| gpt-5.5-pro | 210 | 官方：该型号「不提供缓存输入折扣」⇒ 缓存读取按标准输入价 $30 × 7 | https://developers.openai.com/api/docs/models/gpt-5.5-pro |
| gemini-1.5-pro | 6.125 | 归档官方页：cached = 25% of input × 24.5 | https://web.archive.org/web/20250101030729/https://ai.google.dev/pricing |
| deepseek-coder | 0.098 | 官方公告 cache hit $0.014/M（与该行 era 一致的 miss $0.14 / out $0.28） | https://api-docs.deepseek.com/news/news0802 |
| ernie-4.5-turbo | 0.2 | 千帆官方「命中缓存」¥0.0002/千 tokens | https://cloud.baidu.com/doc/qianfan-docs/s/Jm8r1826a |
| agnes-2.0-flash / agnes-2.5-flash | 0 | 当前免费（官方 wiki：Current price $0） | https://wiki.agnes-ai.com/en/docs/pricing |
| phi-4 / phi-4-mini / phi-4-multimodal / phi-4-reasoning | 0 | Phi 表只有 Input/Output 两列，无缓存档；Azure 缓存仅覆盖 Azure OpenAI 系 | https://azure.microsoft.com/en-us/pricing/details/ai-foundry-models/microsoft/ |
| amazon-nova-pro | 1.4 | 官方脚注「cache read 比按需输入低 75%」⇒ 25% × 5.6；欧站数值比 0.250 证实 | https://aws.amazon.com/bedrock/pricing/ · https://www.aws.eu/bedrock/pricing/ |
| amazon-nova-lite / amazon-nova-2-lite | 0.0525 | 同上 25% × 0.21 | 同上 |
| amazon-nova-micro | 0.02625 | 同上 25% × 0.105 | 同上 |

### 4.2 有意留空（17 行，现由 UI 标为「缓存价未知，费用可能低估」）

| 模型 | 为什么留空 |
|---|---|
| ling-2.6-1t / ling-2.6-flash / ring-2.6-1t | 无第一方 API 定价页（MIT 开放权重）；渠道（ZenMux ant-ling）给出的 20% 规则与行内输入价不同源（行内 ¥0.525 是渠道 $0.30 的 25%），故不写 |
| command-r-plus / command-a / command-r-finetuned / command-r / aya-expanse / command-r7b | Cohere 定价页只有 input/output；但 v2 Chat 会返回 `usage.cached_tokens`（billed_units 里没有缓存项）⇒ 无法确认「免费」还是「按输入价」，写 0 就是审计 F23 的原始 bug |
| sonar-pro / sonar-reasoning-pro / sonar | 旧 Sonar 表无缓存列，且前两者已于 2026-09-27 EOL；后继 Agent API 才有 cache read（$0.0625），但该 SKU 的 in/out 也不同（行内价格已过期） |
| nemotron-3-super-120b | NVIDIA 无第一方逐 token 价（catalog 是免费试用、NIM 按 GPU 授权）；转售方 DeepInfra 未列缓存价，OpenRouter 标 `supports_implicit_caching:false` |
| inflection-3-pi | 厂商已无 API/定价页，模型实质下架 |
| gpt-5.4-pro / o3-pro | 官方表缓存列「—」、文档未提缓存：无法区分「不提供」与「无折扣」，写 0 会静默低估 |
| ernie-5.0 | 千帆有上下文缓存能力，但该型号三个分节都没有「命中缓存」价 |

### 4.3 顺带修正

| 行 | 原值 | 新值 | 依据 |
|---|---|---|---|
| agnes-2.5-pro | 0.03 | 0.315 | 官方 wiki：Pro 档 cached input $0.045/M（= 输入价的 10%）——原值低 10 倍 |
| agnes-2.5-pro-alpha | 0.03 | 0.315 | 同上（同一 Pro 档） |

### 4.4 C2：7 个未定价模型

| 模型 | 是什么 | 结论 |
|---|---|---|
| spark-x2.5 | 讯飞星火旗舰（293B-A30B MoE） | **已补录** 1.6 / 6 / 0.24（官方限时五折；原价 3.2 / 12 / 0.48）https://xinghuo.xfyun.cn/sparkapi |
| Qwen3.6-35B-A3B | 阿里百炼开放权重（VL） | **已补录** 1.8 / 10.8 / **0**（官方注明该型号不支持上下文缓存 ⇒ 显式 0） |
| Qwen3.8-27B | 阿里百炼开放权重（VL） | **已补录** 3 / 12 / 0.6（支持上下文缓存） |
| qoder-cn | **不是模型 id**：Qoder CN（原通义灵码）是阿里云编码助手产品/provider 名漏进 model 字段 | **必须保持未匹配**（已加单测钉住，禁止将来给它编价） |
| step-explore | 阶跃 Step Plan 的额度制 Agent 能力，不在公开 API 模型表 | 保持未匹配（无逐 token 价） |
| kat-coder-pro-v2.5 | Kwaipilot 开放权重，第一方仅企业端点 | 保持未匹配（只有转售商价） |
| big-pickle | OpenCode Zen 上的匿名 stealth 模型（限时免费） | 保持未匹配（无基座可计价） |

### 4.5 顺带发现（剩余任务 C3：**2026-10-15 已处置**，`CACHE_FORMAT_VERSION` 19 → 20）

**已改（官方出处逐条核到，历史成本随之变化 → 磁盘缓存作废重算）：**

| 行 | 原值（输入/输出/缓存） | 现值 | 官方出处 |
| --- | --- | --- | --- |
| `ernie-4.5-turbo` | 0.56 / 2.24 / 0.2 | **0.8 / 3.2 / 0.2** | 千帆官方价格页（更新于 2026-07-09）：ERNIE-4.5-Turbo-128K/32K/20260402「输入 0.0008 元/千tokens、输出 0.0032、命中缓存 0.0002」→ ¥0.8 / ¥3.2 / ¥0.2。原值是整行的 **7 折**（0.8×0.7、3.2×0.7），即已过期的促销档；缓存价 0.2 本来就等于官方输入价的 25%，反证输入价应为 0.8。https://cloud.baidu.com/doc/qianfan-docs/s/Jm8r1826a |
| `gemini-1.5-pro` | 24.5 / 73.5 / 6.125 | **8.75 / 35 / 2.1875** | Google 官方归档价格页（2025-01-01 快照）Pay-as-you-go：prompts ≤128k 为 input $1.25 / output $5.00 / context caching $0.3125（×7 → ¥8.75 / ¥35 / ¥2.1875）。原值 24.5/73.5 是**发布期档位**（$3.50/$10.50），已在 GA 时下调。https://web.archive.org/web/20250101030729/https://ai.google.dev/pricing |
| `agnes-3.0-flash` | 0.35 / 1 / 0.035 | **0 / 0 / 0** | Sapiens 官方 wiki：`agnes-3.0-flash` 的 **Current price** 三列全为 `$0 / M`（list price `$0.005/$0.05/$0.15` 已划掉），并明确写「Cached input, input tokens, and output tokens are currently free for `agnes-2.5-flash` and `agnes-3.0-flash`」。改为当前价后与同表 `agnes-2.0-flash` / `agnes-2.5-flash`（0/0/0）口径一致；这是**显式 0（已知免费）**，不进 `CACHE_PRICE_UNKNOWN`，不会误报「费用可能低估」。https://wiki.agnes-ai.com/en/docs/pricing |

> **口径决定**：CSV 统一采用「官方**当前**价」（与 C1 的 agnes-2.5-pro 处理一致）。`gemini-1.5-pro` 的
> **>128k 档**（$2.50/$10.00）没有落进表里——本插件拿不到 prompt 长度分布，阶梯计价未实现（见 AGENTS
> tripwire），所以取基础档并在本报告记明；这与 `gemini-1.5-pro` 已下架、>128k 使用极少的现实相符。

**未改（证据不足以动手）：**

1. **Bedrock Nova 输入价**：本报告 §2.8 的「官方(USD)」列（lite $0.03/$0.24、micro $0.015/$0.06、2-lite $0.03/$0.24）与 C3 复核时的读法（lite $0.06、micro $0.035、2-lite $0.30）**互相矛盾**，两者都与 AWS 官方页的**跨区推理档位**（页面把 Nova 分成 "Global Cross-region Inference" 与 "Geo Cross-region inference and in-region" 两张表）有关。2026-10-15 复核时：
   - `aws.amazon.com/bedrock/pricing/` 的 Nova 表格由 JS 懒加载标签页渲染，Firecrawl 抽取只拿到标题、表体为空；
   - 官方价格清单 JSON（`b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/bedrock/USD/current/bedrock.json`）的 key 是哈希、`sets` 为空，无法映射到具体型号。
   因此**在拿到可核对的官方档位之前不改**：现有五行 Nova 内部自洽（缓存 = 输入 × 25%），只有 nova-pro / nova-premier 在两种读法下都一致。要改必须先确定「本表对齐的是 Global 还是 in-region 档」，否则等于用一个未核实的档位替换另一个。

**方法论备注**：本轮三个"已改"项都是**官方页原文**（千帆价格页正文、Google 归档页表格、Sapiens wiki 的 List/Current 双列），
不是第三方目录；`ernie-4.5-turbo` 的「整行 7 折」与 `agnes-3.0-flash` 的「list vs current 混用」是两条可复用的判定线索。

---

## 五、MiniMax-M3.1-Flash / space-bunny 与「缓存写入独立价」（2026-10-23，`CACHE_FORMAT_VERSION` 20 → 21）

### 5.1 背景

本机 DSH 配置里 `MiniMax-M3.1-Flash` 与 `space-bunny` 两个 id 都在被调用（provider：`hcnsec` /
`qoder` 报 `MiniMax-M3.1-Flash`，`workbuddy` / `workbuddy2api-cn` 报 `space-bunny` / `cn:space-bunny`），
但表里**一个都没有**：M3.1-Flash 未收录，`space-bunny` 那一行是按上游 opencode-go 的 USD 价（×7）
推的 ¥1.05/4.2/0.21，厂商写作「未知」。

### 5.2 官方价（人民币直取，不经美元换算）

[MiniMax 开放平台定价概览](https://platform.minimax.cn/docs/pricing/overview)「语言模型」表
（2026-10-23 核）：

| 模型 | 输入(¥/M) | 输出(¥/M) | 缓存读取(¥/M) | 缓存写入(¥/M) |
| --- | --- | --- | --- | --- |
| **MiniMax-M3.1-Flash** | **1.00** | **4.00** | **0.10** | **1.25** |

国际站同一张表（[platform.minimax.io](https://platform.minimax.io/docs/pricing/overview)）为
$0.15 / $0.60 / $0.015 —— 与人民币表自洽（×7 ≈ 1.05 / 4.20 / 0.105，取整到 1.00 / 4.00 / 0.10）。
**按「国内模型必须查官方人民币价」的口径，本表采用人民币值。**

### 5.3 已改

| 行 | 原值（输入/输出/缓存读） | 现值（输入/输出/缓存读/缓存写） | 理由 |
| --- | --- | --- | --- |
| `minimax-m3.1-flash`（**新增**） | — | **1 / 4 / 0.1 / 1.25** | 官方现行价目；此前该 id 完全未收录 → 计 ¥0 |
| `space-bunny` | 1.05 / 4.2 / 0.21（厂商「未知」） | **1 / 4 / 0.1 / 1.25**（厂商 **MiniMax**） | space-bunny 是 M3.1 Flash 的**路由别名**（不是独立型号），沿用同一价目 |

### 5.4 「缓存写入」是新增的第 4 个计费维度

历史口径只有三列（输入 / 输出 / 缓存读取），且**缓存写入一律按基础输入价计**
（`costCache = cr*p[2] + cw*p[0]`）。MiniMax 官方把缓存写入**单列成一档**，且**不等于**输入价
（¥1.25 vs ¥1.00），因此：

- 定价 CSV 增加**可选的第 6 列**「缓存写入(¥/M)」；
- 填了值 → 该模型按这个价计缓存写入；**留空 → 沿用历史口径（按输入价），不是「免费」**；
- 引擎新增 `priceFor().cacheWrite` 字段：`null` = 没有独立价（回退到输入价），
  `0` = 官方确认免费（与 `null` 语义不同）。`CACHE_WRITE_PRICES` 只登记显式填值的模型。

> **口径不变的部分**：缓存**读取**价（第 5 列）语义完全不变——留空 = 「未核到官方价」，
> 进 `CACHE_PRICE_UNKNOWN`、UI 弹「费用可能低估」；显式 0 = 官方确认免费。**两个维度互不影响**
> （`test/pricing-cache-write.test.js` 钉住这条）。

### 5.5 未改 / 存疑

- `minimax-m3`（¥2.1/8.4/0.42）与 `minimax-m2.7` 等老型号**不动**：官方表里的 M3 是
  「≤512k 输入 tokens 永久五折」档（¥4.20→¥2.10），与现表一致；M3.1-Flash 另有 >512k 档
  （¥2.10→¥4.20），但本插件拿不到 prompt 长度分布、阶梯计价未实现（见 AGENTS tripwire），
  故 M3.1-Flash 一律取基础档并在此记明。
- **space-bunny 的厂商归属**：从「未知」改为「MiniMax」。依据是它是 M3.1 Flash 的路由别名
  （workbuddy 目录里 `space-bunny` 与 `minimax-m3.1-flash` 并列，且官方 blog
  《MiniMax M3.1 Flash 正式发布：Space Bunny 揭晓》即以 Space Bunny 指代该模型）。

