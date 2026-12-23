# mgAPI

API intermediaria de reclamos. Recibe el ingreso desde una automatización de GoHighLevel, lo valida y lo
reenvía a la API externa. Guarda cada cuerpo recibido, cifrado, durante 90 días para poder reprocesar (ver docs/05).

## Arranque rápido

```bash
npm install
cp .env.example .env      # completar los valores; ver docs/04-despliegue-operacion.md
npm test                  # 46 pruebas, sin dependencias externas
npm run catalogo          # regenera el catálogo desde los Excel de MG
npm run dev
```

Requiere Node 24 o superior: el proyecto ejecuta TypeScript directamente, sin paso de compilación.

## Documentación

| Documento | Contenido |
|---|---|
| [Arquitectura](docs/01-arquitectura.md) | Qué hace, cómo está armado y por qué se decidió así |
| [Seguridad](docs/02-seguridad.md) | Modelo de amenazas, los diez controles y los límites conocidos |
| [Contrato de la API](docs/03-contrato-api.md) | Endpoint, cabeceras, cuerpos, códigos de error y configuración en GHL |
| [Despliegue y operación](docs/04-despliegue-operacion.md) | VPS, Docker, Caddy, rotación de secretos y respuesta a incidentes |
| [Modos de prueba](docs/05-modos-de-prueba.md) | Modo captura para descubrir el formato de GHL, y modo sin Zoho para operar sin credenciales |
| [Payload de GHL](docs/06-payload-ghl.md) | Qué debe enviar GHL, la regla de selección de variante y la traducción a Zoho |
| [webhook-ghl.json](docs/webhook-ghl.json) | El cuerpo listo para pegar en la acción de webhook de GHL |
| [contrato-mgapi.json](docs/contrato-mgapi.json) | Todo lo anterior en un solo JSON, para pasárselo a otra herramienta |

## Principio

Lo que no se guarda no se puede filtrar.
