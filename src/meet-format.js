const plural = new Intl.PluralRules('ru');
const trackNames = { one: 'аудиодорожка', few: 'аудиодорожки', many: 'аудиодорожек' };

export function formatAudioTracks(count) {
  return `${count} ${trackNames[plural.select(count)]}`;
}
