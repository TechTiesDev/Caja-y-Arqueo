(function () {
  // Configuración de endpoint API para despliegues desacoplados (ej. Cloudflare Pages -> VPS).
  // En modo todo-en-uno local/VPS o APK Android (file://), dejar API_BASE_URL vacío ('').
  var config = {
    API_BASE_URL: 'https://api-cya.ties.com.ar/api/v1',
    // API_BASE_URL: 'https://api-caja.tudominio.com',
  };

  var raw = String(config.API_BASE_URL || '').trim().replace(/\/+$/, '');
  var host = (window.location && window.location.hostname) || '';

  // Resolución automática opcional en Cloudflare Pages si API_BASE_URL está vacío:
  // caja.<dominio> -> https://api-caja.<dominio>
  if (!raw && window.location && window.location.protocol !== 'file:') {
    if (host.indexOf('caja.') === 0 && host !== 'localhost' && host !== '127.0.0.1') {
      raw = 'https://api-' + host;
    } else if (host.endsWith('.pages.dev')) {
      // Para *.pages.dev, definir explícitamente API_BASE_URL arriba antes de desplegar
      raw = '';
    }
  }

  config.API_BASE_URL = raw;
  window.APP_CONFIG = config;
})();
