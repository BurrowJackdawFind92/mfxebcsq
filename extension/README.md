# hCaptcha Human Loop Bridge — браузерное расширение

MV3-расширение Chromium, которое автоматически решает hCaptcha на любой
странице, когда включён тогл «Авто-решение». Под капотом — связка из:

- **content-script** — следит за страницей, кликает чекбокс hCaptcha;
- **background service worker** — получает событие об удачном клике,
  снимает challenge, прогоняет через VLM-протокол и применяет ответ.
- **VLM-протокол (`vlm_protocol.js`)** — JS-порт логики из python-солвера
  [`hcaptcha_auto_solver.py`](https://github.com/DanOps-1/Gpt-Agreement-Payment/blob/main/CTF-pay/hcaptcha_auto_solver.py):
  на канвасе детектятся кандидаты (3×3 сетка `G1..G9` для click-задач или
  source/target-объекты `S1..` / `T1..` для drag-задач), рисуется overlay
  с подписями, в модель уходит system-prompt + оригинал + overlay +
  candidate JSON, в ответ модель присылает `{"action":"click","selected_ids":[...]}`
  или `{"action":"drag","source_id":"S1","target_id":"T2"}`. Расширение
  маппит ID → координаты и кликает/перетаскивает.

Логика автопилота уже работает с закрытым попапом — попап нужен только
чтобы один раз ввести API-key и включить тогл.

> Расширение по сути является браузерной альтернативой python-солвера
> [`hcaptcha_solver/auto_solver.py`](../hcaptcha_solver/auto_solver.py),
> который мы выделили из апстрим-проекта
> [`DanOps-1/Gpt-Agreement-Payment`](https://github.com/DanOps-1/Gpt-Agreement-Payment).
> Это полезно, когда хочется решать hCaptcha прямо в обычном Chromium,
> без отдельного Playwright-процесса.

---

## Установка (load unpacked)

1. Открой в Chromium-браузере `chrome://extensions/`.
2. Включи переключатель «Developer mode» (правый верхний угол).
3. Нажми **Load unpacked** и выбери папку `extension/` из этого репо.
4. Иконка расширения появится в тулбаре. Закрепи её для удобства.

Скачать репо целиком одним архивом, если ещё не клонировано:

```bash
git clone https://github.com/BurrowJackdawFind92/mfxebcsq.git
cd mfxebcsq/extension
```

---

## Настройка

Открой попап (клик по иконке расширения):

| Поле                                   | Значение по умолчанию                                                       |
|----------------------------------------|------------------------------------------------------------------------------|
| Checkbox selector                      | `#checkbox`                                                                 |
| Task selector                          | `#prompt-question > span`                                                   |
| Image selector                         | `body > div > div.challenge-container > div > div > canvas`                 |
| Provider                               | `OpenAI` (как в python-солвере)                                             |
| Base URL                               | `https://api.openai.com/v1`                                                 |
| API key                                | *пусто, заполни своим*                                                      |
| Model                                  | `gpt-4o`                                                                    |

**Provider** — переключатель OpenAI-совместимого endpoint:

- `OpenAI` *(default, как в python-солвере)*: `https://api.openai.com/v1` + `gpt-4o`.
- `OpenRouter` *(запасной)*: `https://openrouter.ai/api/v1` + `google/gemini-2.5-flash`. Подойдут также `anthropic/claude-3.5-sonnet`, `qwen/qwen-2-vl-72b-instruct`, `openai/gpt-4o-mini` и другие мультимодальные модели каталога.
- `Custom` — любой OpenAI-совместимый сервер (Azure OpenAI, vLLM, LM Studio, Ollama через `/v1`, корпоративный gateway). В Base URL впиши `https://example.com/v1`, в Model — имя модели.

Все настройки сохраняются в `chrome.storage.local`. API key хранится
**локально** в браузере и не уходит никуда, кроме endpoint, который ты
указал.

---

## Использование

1. Включи тогл **«Авто-решение (попап можно закрыть)»** в попапе.
2. Перейди на страницу с hCaptcha.
3. Дальше расширение делает всё само — попап можно закрыть. Можно
   следить за прогрессом, открыв `chrome://extensions/ → Service Worker
   → Inspect` и глядя в консоль background-а.

Если нужно прогнать одну итерацию вручную, нажми кнопку **Run once on
this page** (попап должен быть открыт).

### Тогл «Проверять выполнение через refresh»

По умолчанию расширение определяет успех challenge по появлению
галочки `.check { display: block }`. Включи этот тогл, если в твоём
случае надёжнее ориентироваться на исчезновение кнопки refresh.

### Save folder *(опционально)*

Для отладки можно выбрать папку, куда расширение будет складывать
скриншоты захваченных challenge-окон. Если папка не выбрана, автопилот
просто пропускает сохранение — на работу солвера это не влияет.

---

## Структура

```
extension/
├── manifest.json          # MV3 manifest, host_permissions: <all_urls>
├── background.js          # service worker: bgSolveOnce — оркестрация автопилота
├── content.js             # in-page: auto-click checkbox, выполнение action на canvas
├── vlm_protocol.js        # candidate detection + overlay + VLM call
│                          # (port of hcaptcha_auto_solver.py логики)
├── html2canvas.min.js     # для снятия скриншота canvas из DOM
├── popup.html / popup.js  # UI настроек + ручной режим
├── review.html / review.js # окно ревью (открывается через background)
├── ui.css
└── prompts/
    ├── click.txt          # legacy промпт (теперь не используется,
    └── dragndrop.txt      # промпт встроен в vlm_protocol.js)
```

Ключевые места:

- Авто-кликер чекбокса в content-script: `content.js → startStoredAutoClick()`.
- Полный автопилот в background: `background.js → bgSolveOnce(tabId)`
  (запускается из onMessage `bridge-autoclick-checkbox-clicked`).
- VLM-протокол: `vlm_protocol.js → VLMProtocol.askVLM(...)`. Импортируется
  в SW через `importScripts("vlm_protocol.js")`, в попап — `<script src="vlm_protocol.js">`.
  Возвращает action-объект (`{action:"click", points:[...]}` /
  `{action:"drag", from:[], to:[]}`) с координатами 0..1, который
  напрямую передаётся в `executeCaptchaAction` в content.js.
- Endpoint резолвится через `bgResolveEndpoint(settings)` с учётом
  выбранного provider; всегда вызывается `${baseUrl}/chat/completions`.

---

## Замечания и ограничения

- Расширение использует `host_permissions: ["<all_urls>"]` — этого
  требует messaging между content/background для произвольных сайтов с
  hCaptcha. Если хочется ограничить домены, отредактируй `manifest.json`.
- На реальных страницах с hCaptcha (не на локальном Stripe-bridge)
  hCaptcha детектит автоматизацию — успех зависит от того, насколько
  модель аккуратно попадает в координаты, и от уровня риска,
  который выставляет hCaptcha сайту. Это honest-effort инструмент, а не
  гарантированный обход.
- Не используй чужие чувствительные API-ключи; помни, что включённое
  расширение видит content всех страниц по `<all_urls>`.

---

## Лицензия

MIT, как и весь репозиторий. См. [`../LICENSE`](../LICENSE) и
[`../NOTICE`](../NOTICE).
