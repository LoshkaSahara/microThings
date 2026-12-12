# Spec Kit в microThings

Закреплён **GitHub Spec Kit 1.4.8**, стабильный релиз от 4 декабря 2026 года, commit `4ffb98d96e958f51492544e31a6edeee2f029cfd`.
Источники: [release](https://github.com/github/spec-kit/releases/tag/v1.4.8), [установка](https://github.github.io/spec-kit/installation.html), [Codex integration](https://github.github.io/spec-kit/integrations/codex.html).

## После клонирования

Открыть корень проекта в Codex. Общие skills уже лежат в `.agents/skills/speckit-*/SKILL.md`; правила автоматического выбора процесса — [AGENTS.md](AGENTS.md), принципы — [конституция](.specify/memory/constitution.md). Достаточно обычного текстового запроса. Если клиент запущен до появления skills, открыть новую сессию в этом проекте. Не требуется вводить команды Spec Kit вручную для каждой задачи.

Для скриптов нужен PowerShell 7 (`pwsh`), в том числе на Linux; для CLI — uv, Python 3.11+ (bootstrap выбирает 3.13), Git. Это инструменты разработки, не runtime приложения. Восстановление из проверенного commit:

```powershell
pwsh -NoProfile -File scripts/bootstrap-speckit.ps1
pwsh -NoProfile -File scripts/check-speckit.ps1
```

Bootstrap ставит `specify` в `.security-tools/spec-kit-bin/` (на Windows `specify.exe`), не меняет PATH и файлы проекта. Проверка: `./.security-tools/spec-kit-bin/specify --version` (Windows: `specify.exe`). `-Offline` использует существующий uv cache. Первое восстановление требует сети; при отсутствии uv установить его по официальной инструкции, не скачивать исполняемые файлы из произвольных источников. Python/CLI и их зависимости остаются исключены из Git.

CLI не нужен для чтения уже версионируемых skills и основных PowerShell scripts с обычными шаблонами. Для составных template layers upstream resolver может потребовать Python + PyYAML; при отсутствии доступного `python` указать `SPECKIT_PYTHON_EXECUTABLE` на Python из окружения инструмента. Установка CLI включает PyYAML.

**Не запускать повторный `specify init --here --force` поверх рабочего проекта:** он может заменить кастомизацию. При потере общих файлов восстановить их из Git. Для обновления сначала установить новую закреплённую версию в отдельном временном проекте, сравнить skills/templates/scripts, перенести осознанные изменения, обновить manifests/хеши и повторить проверки. Не изменять версию microThings.

## Реальный процесс

Небольшое исправление: Анализ → Реализация → Тестирование. Новое mini-app, AI, security, архитектура, системный механизм или сложный дефект: Specify → Clarify → Plan → Checklist → Tasks → Analyze → Implement → Тестирование. Агент читает skill только текущего этапа и сам выполняет его в этой сессии. Reviewer checklist поручен тому же агенту; существенные неоднозначности, архитектурные решения и неразрешённые изменения protected contracts согласуются с владельцем.

Штатный workflow `speckit` сохранён как upstream-артефакт, но его укороченный `workflow run` не используется для процесса microThings. Автоматический выбор задаётся инструкциями агента, а не фоновым сервисом или классификатором строк. Поэтому качество следования правилам зависит от используемого агента; smoke не доказывает поведение каждой будущей модели.

Спецификации новых работ находятся в `specs/NNN-name/`. Для продолжения существующей feature агент задаёт `SPECIFY_FEATURE_DIRECTORY=specs/NNN-name` или локальный `.specify/feature.json`; имя Git-ветки не определяет каталог. Не создавать feature задним числом для готовых mini-app. Рабочие feature-артефакты остаются локальными и не входят в публичную копию.

## Публикуемый состав

Точный список 38 общих файлов и SHA-256 неизменённых upstream files: [scripts/spec-kit-files.json](scripts/spec-kit-files.json). Он включает AGENTS, эту инструкцию, лицензию, `.gitattributes` для одинаковых хешей на Windows/Unix, девять skills, конституцию/её template metadata, init/integration manifests, семь PowerShell/Python scripts, пять core templates, проектный tasks override, bundled workflow/registry, bootstrap и smoke. `specs/` содержит локальные планы, исследования и checklist; каталог исключён из Git и публикации. `.gitignore` и CI smoke входят в общую конфигурацию репозитория.

Исключены целиком `.codex`, `.claude`, `.opencode`, остальные `.agents`, локальный `CONTEXT.md`, opencode config, `.security-tools`, `.security-audit`, feature pointer, workflow runs/cache/local state, credentials и trust. Существующие исключения аудита сохранены. `publication-ready/` содержит разрешённые исходники и этот же общий набор; исходная Git-история туда не переносится. Никаких новых runtime dependencies, изменений bundler/installer или автоматической публикации.

MIT attribution для upstream: [SPEC_KIT_LICENSE.txt](SPEC_KIT_LICENSE.txt).

## Проверки

UI-прогоны выбираются по влиянию изменений согласно принципу IX конституции: локальная
правка microChat не требует UI-проверки microMeet без затронутых общих зависимостей.
Если интерфейс и наблюдаемое поведение не меняются, повторный UI-прогон не выполняется.
План/задачи должны объяснять выбранный охват и пропуски; полный UI-прогон требует
обоснования или прямого поручения. Применимые проверки кода, сборки и безопасности
сохраняются. Это правило планирования проверок; само по себе оно не добавляет
автоматическую фильтрацию сценариев в существующий CI.

GitHub Actions выполняет проверки, которые доступны в CI, включая smoke Spec Kit командой `pwsh -NoProfile -File scripts/check-speckit.ps1`. Он проверяет состав, upstream-хеши и работу скриптов на синтетической feature во временном каталоге. В плане указывай сценарии, которым нужна локальная среда, и причину локального запуска. Применимые проверки приложения и платформенные ограничения описаны в [CI.md](CI.md). Внутренние отчёты и история проверок хранятся локально.
