# Интерактивные макеты MicroThings

Из корня проекта запусти `npx --no-install vite` и открой [галерею](http://127.0.0.1:1420/docs/design/index.html). Команда `npm run dev` запускает приложение Electron.
Галерея требует Vite для штатного `?raw` импорта локальных SVG; не предназначена для открытия через file://. В production bundle макеты не добавляются.

Переключатели Latte/Mocha и пяти приложений меняют только представление примера. Доступны обычная/primary/disabled кнопки, монохромный тулбар с отменой повторным кликом, выбранное меню, поле focus/blur, карточка, checkbox, slider и tooltip. Демонстрационные данные не сохраняются и не отправляются. Ссылки внизу открывают все девять действующих HTML entry; native IPC, capture, запись и обработка встреч в браузере недоступны.

## Источники

- Утверждённые правила: [DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md), без новых дизайнерских решений.
- Геометрию определяют `src/styles/chat.css` и `src/styles/ui-components.css`. Размеры приведены в [разделе 2 стандарта](../DESIGN_SYSTEM.md#2-геометрия-и-типографика). Галерея подключает рабочие стили напрямую.
- Общие роли Catppuccin: `src/styles/design-tokens.css`; состояния: `src/styles/ui-components.css`.
- Оригинальные Lucide0.468.0: `assets/icons/lucide/`, SHA256/aliases в manifest.json; ISC + Feather MIT в LICENSE.txt. Единый renderer `src/ui-icons.js`, старые API сохранены адаптерами.
- Локальный Inter4.1: `assets/fonts/inter/`, полный OFL и SHA256; нет runtime/CDN запросов. Существующие логотипы из public/brand сохранены.

## Границы проверки

Осмотр браузера подтверждает только видимые HTML-состояния в указанном размере. Он не подтверждает перенос, resize/lifecycle native окон, WGC/multi-monitor, реальную запись/паузу/экспорт, модели редакторов, DPI Windows или WebKitGTK Debian. Системные выпадающие списки сохраняют native поведение и платформенные ограничения оформления; wrapper-селекты с существующим Lucide chevron не получают вторую стрелку. Snap properties/Undo требуют синтетического снимка в native тестовой среде.

Чек-лист DESIGN_SYSTEM.md служит шаблоном приёмки. Результаты проверок фиксируй в задачах активной спецификации с указанием окружения и ревизии.
