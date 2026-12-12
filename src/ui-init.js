import { applyUiIcons } from './ui-icons.js';
import { installTooltips, installRangeAppearance } from './ui-components.js';

applyUiIcons();
installTooltips();
if (document.documentElement.dataset.app === 'micro-snap') installRangeAppearance();
