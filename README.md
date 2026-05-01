# hcaptcha-solver

Самостоятельный модуль автосолвера hCaptcha, выделенный из проекта
[`DanOps-1/Gpt-Agreement-Payment`](https://github.com/DanOps-1/Gpt-Agreement-Payment)
(папка `CTF-pay/`). Под капотом — три слоя решения:

1. **VLM** (опционально) — любой OpenAI-совместимый
   `/v1/chat/completions` endpoint (по умолчанию `gpt-4o`).
2. **CLIP** (`openai/clip-vit-base-patch32`) — для классических 3×3
   tile-задач.
3. **OpenCV / эвристики** — для drag-and-drop, shape-matching и пр.

Управление браузером — через **Playwright** (Chromium). Подробное
описание архитектуры решения см. в [`docs/hcaptcha-solver.md`](docs/hcaptcha-solver.md).

> Этот код предназначен для отладки и автоматизации **собственных**
> bridge-страниц hCaptcha. Использование против чужих сервисов может
> нарушать их условия использования.

---

## Быстрый старт

### 1. Клонировать и поставить зависимости

```bash
git clone https://github.com/BurrowJackdawFind92/mfxebcsq.git hcaptcha-solver
cd hcaptcha-solver

python3 -m venv .venv
source .venv/bin/activate

pip install --upgrade pip
pip install -e .
python -m playwright install chromium
```

ML-стек (`torch`, `transformers`) тяжёлый — можно сразу поставить
CPU-only-сборку torch:

```bash
pip install torch --index-url https://download.pytorch.org/whl/cpu
pip install -e .
```

### 2. Указать VLM-эндпоинт (опционально, но рекомендуется)

```bash
cp .env.example .env
# отредактируй .env — минимум CTF_VLM_API_KEY
set -a; source .env; set +a
```

Если переменные не выставлены, солвер всё равно работает — просто
пропускает VLM-слой и сразу идёт в CLIP/OpenCV.

### 3. Запуск

CLI зарегистрирован в двух местах: как `hcaptcha-solver` (entry point)
и как `python -m hcaptcha_solver`.

```bash
# Базовый запуск против локальной bridge-страницы
hcaptcha-solver http://127.0.0.1:42625/index.html

# С увеличенным таймаутом и debug-папкой
hcaptcha-solver http://127.0.0.1:42625/index.html \
    --timeout 240 \
    --out-dir /tmp/hcaptcha_solver_debug

# Headed-режим, чтобы видеть, что происходит в браузере
hcaptcha-solver http://127.0.0.1:42625/index.html --headed

# Без VLM, только CLIP+OpenCV
hcaptcha-solver http://127.0.0.1:42625/index.html --no-vlm

# Через прокси
hcaptcha-solver http://127.0.0.1:42625/index.html \
    --proxy-url http://user:pass@host:port
```

Полный список ключей — `hcaptcha-solver --help`.

### 4. Использование как библиотека

```python
from pathlib import Path
from hcaptcha_solver.auto_solver import solve_bridge

result = solve_bridge(
    "http://127.0.0.1:42625/index.html",
    timeout_s=180,
    out_dir=Path("/tmp/hcaptcha_solver_debug"),
    headless=True,
    vlm_cfg={
        "enabled": True,
        "base_url": "https://api.openai.com/v1",
        "api_key": "sk-...",
        "model": "gpt-4o",
        "timeout_s": 45,
    },
)
print(result)
```

Низкоуровневый интерактивный helper для отладки bridge-страниц:

```bash
hcaptcha-bridge-helper http://127.0.0.1:42625/index.html
# затем команды через stdin: TEXT, SHOT /tmp/x.png, ECLICK 238 145, VERIFY, STATE
```

---

## Структура репозитория

```
hcaptcha-solver/
├── hcaptcha_solver/
│   ├── __init__.py
│   ├── __main__.py          # python -m hcaptcha_solver
│   ├── auto_solver.py       # основной solver (CLI: hcaptcha-solver)
│   └── bridge_helper.py     # отладочный helper (CLI: hcaptcha-bridge-helper)
├── docs/
│   └── hcaptcha-solver.md   # подробное описание архитектуры
├── pyproject.toml
├── requirements.txt
├── .env.example
├── LICENSE                  # MIT (как в исходном проекте)
├── NOTICE                   # атрибуция апстрима
└── .github/workflows/ci.yml
```

---

## Переменные окружения

| Переменная          | По умолчанию                  | Назначение                                           |
|---------------------|-------------------------------|------------------------------------------------------|
| `CTF_VLM_BASE_URL`  | `https://api.openai.com/v1`   | OpenAI-совместимый endpoint (Azure/OpenRouter/vLLM…) |
| `CTF_VLM_API_KEY`   | *(пусто — VLM-слой выкл.)*    | API key для VLM                                      |
| `CTF_VLM_MODEL`     | `gpt-4o`                      | Имя модели                                           |
| `CTF_VLM_TIMEOUT`   | `45`                          | Таймаут одного VLM-запроса, сек                      |

Те же значения дублируются CLI-флагами (`--vlm-base-url`, `--vlm-api-key`,
`--vlm-model`, `--vlm-timeout`, `--no-vlm`) — флаги имеют приоритет над `env`.

---

## Системные требования

- Python ≥ 3.10
- ~5 GB на ML-зависимости (torch + transformers + CLIP weights)
- Доступ в интернет к VLM-endpoint (если используется) и hCaptcha
- Playwright Chromium: ставится через `python -m playwright install chromium`

---

## Лицензия и атрибуция

Код распространяется под лицензией [MIT](LICENSE) — той же, что и
исходный проект. Подробности об извлечённых файлах и сделанных
изменениях см. в [`NOTICE`](NOTICE).

Upstream: <https://github.com/DanOps-1/Gpt-Agreement-Payment>
