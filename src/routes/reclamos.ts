import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { verificarClave, verificarClaveLectura, verificarFirma } from '../security/autenticacion.ts';
import { estaBloqueada, ipPermitida, limpiarFallos, registrarFallo } from '../security/perimetro.ts';
import { advertencias, resumenInterpretado } from '../schemas/reclamo.ts';
import { formaDelCuerpo, procesarPayloadGhl } from '../schemas/ingesta-ghl.ts';
import { interpretarRespuestaZoho, mapearAZoho } from '../upstream/zoho.ts';
import { consumirPresupuesto } from '../upstream/cliente.ts';
import { entorno } from '../env.ts';
import type { ColaReintentos } from '../cola/cola.ts';
import { acotar } from '../diagnostico/ejecuciones.ts';
import type { RegistroEjecuciones } from '../diagnostico/ejecuciones.ts';
import type { RegistroDiagnostico } from '../diagnostico/registro.ts';
import type { Reclamo } from '../schemas/reclamo.ts';
import type { ResultadoUpstream } from '../upstream/cliente.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** Lo que la ruta resolvio, para la bitacora. Sin datos del reclamante. */
    ejecucion: { resultado: string; detalle: Record<string, unknown> } | null;
  }
}

/** Resultado por defecto cuando la ruta no llego a decidir uno (rechazos previos, errores). */
const RESULTADO_POR_ESTADO: Record<number, string> = {
  400: 'solicitud_invalida',
  401: 'no_autorizado',
  415: 'tipo_no_soportado',
  429: 'demasiadas_solicitudes',
};

export type DependenciasReclamos = {
  cola: ColaReintentos;
  ejecuciones: RegistroEjecuciones;
  diagnostico?: RegistroDiagnostico;
  enviar: (reclamo: Reclamo, idCorrelacion: string) => Promise<ResultadoUpstream>;
};

/**
 * Ruta de ingreso de reclamos. Todo lo que entra aqui esta autenticado,
 * validado de forma estricta y nunca se registra en los logs.
 */
export function rutaReclamos({ cola, enviar, diagnostico, ejecuciones }: DependenciasReclamos): FastifyPluginAsync {
  return async function registrar(app: FastifyInstance): Promise<void> {
    // Primera barrera, antes de leer el cuerpo: a un desconocido no se le parsea nada.
    app.addHook('onRequest', async (peticion, respuesta) => {
      const ip = peticion.ip;

      if (estaBloqueada(ip)) {
        peticion.log.warn({ idCorrelacion: peticion.id, ip }, 'ip_bloqueada_por_intentos_fallidos');

        return respuesta.code(429).send({ error: 'demasiadas_solicitudes' });
      }

      // La IP denegada recibe la misma respuesta que la clave incorrecta:
      // sondear desde afuera no revela si existe una allowlist.
      if (!ipPermitida(ip)) {
        registrarFallo(ip);
        peticion.log.warn({ idCorrelacion: peticion.id, ip }, 'ip_fuera_de_allowlist');

        return respuesta.code(401).send({ error: 'no_autorizado' });
      }

      const resultado = verificarClave(peticion.headers);

      if (!resultado.ok) {
        registrarFallo(ip);
        // El motivo queda en el log interno; el cliente solo recibe "no_autorizado".
        peticion.log.warn({ idCorrelacion: peticion.id, ip, motivo: resultado.motivo }, 'autenticacion_rechazada');

        return respuesta.code(401).send({ error: 'no_autorizado' });
      }

      limpiarFallos(ip);

      // Se exige JSON aqui y no solo por el parser: los parsers de Fastify se
      // comparten entre plugins hermanos, y el modo captura registra uno abierto.
      // Solo aplica a lo que trae cuerpo: una lectura no declara tipo.
      if (peticion.method !== 'GET') {
        const tipo = peticion.headers['content-type'] ?? '';

        if (!tipo.toLowerCase().startsWith('application/json')) {
          return respuesta.code(415).send({ error: 'tipo_no_soportado' });
        }
      }
    });

    // Segunda barrera: la firma necesita el cuerpo, asi que va despues de recibirlo.
    app.addHook('preHandler', async (peticion, respuesta) => {
      const resultado = verificarFirma(peticion.headers, peticion.cuerpoCrudo ?? '');

      if (!resultado.ok) {
        registrarFallo(peticion.ip);
        peticion.log.warn(
          { idCorrelacion: peticion.id, ip: peticion.ip, motivo: resultado.motivo },
          'firma_rechazada',
        );

        return respuesta.code(401).send({ error: 'no_autorizado' });
      }
    });

    app.decorateRequest('ejecucion', null);

    // Bitacora: toda respuesta de POST /reclamos deja una fila, incluidas las que
    // se cortan antes de la ruta (clave mala, JSON roto) o terminan en error.
    app.addHook('onResponse', async (peticion, respuesta) => {
      if (peticion.method !== 'POST') return;

      const estado = respuesta.statusCode;

      try {
        ejecuciones.registrar({
          cuerpoCrudo: peticion.cuerpoCrudo,
          idCorrelacion: String(peticion.id),
          ip: peticion.ip,
          http: estado,
          resultado:
            peticion.ejecucion?.resultado ??
            RESULTADO_POR_ESTADO[estado] ??
            (estado >= 500 ? 'error_interno' : `http_${estado}`),
          ms: Math.round(respuesta.elapsedTime),
          detalle: peticion.ejecucion?.detalle ?? {},
        });
      } catch (error) {
        // La bitacora nunca debe tumbar la respuesta: se avisa y se sigue.
        peticion.log.error(
          { idCorrelacion: String(peticion.id), codigo: error instanceof Error ? error.name : 'desconocido' },
          'bitacora_ejecuciones_fallo',
        );
      }
    });

    // Lectura de la bitacora. Exige la misma clave que el ingreso.
    // ?resultado=<nombre> filtra uno; ?fallas=true deja solo lo que no salio bien.
    app.get('/ejecuciones', async (peticion, respuesta) => {
      const consulta = peticion.query as { resultado?: string; fallas?: string; limite?: string };
      const limite = Math.min(Math.max(Number.parseInt(consulta.limite ?? '', 10) || 100, 1), 1000);

      return respuesta.send({
        resumen: ejecuciones.resumen(),
        ejecuciones: ejecuciones.leer({
          resultado: consulta.resultado,
          soloFallas: consulta.fallas === 'true',
          limite,
        }),
      });
    });

    // Cuerpo completo de una ejecucion, con datos personales. Exige ademas la
    // clave de lectura (X-Mgapi-Lectura), que GHL no tiene. Cada lectura se anota.
    app.get('/ejecuciones/:id/cuerpo', async (peticion, respuesta) => {
      const permiso = verificarClaveLectura(peticion.headers);

      if (!permiso.ok) {
        registrarFallo(peticion.ip);
        peticion.log.warn(
          { idCorrelacion: peticion.id, ip: peticion.ip, motivo: permiso.motivo },
          'lectura_de_cuerpo_rechazada',
        );

        return respuesta.code(401).send({ error: 'no_autorizado' });
      }

      const { id } = peticion.params as { id: string };
      const cuerpo = ejecuciones.leerCuerpo(id);

      peticion.log.info({ idCorrelacion: peticion.id, ejecucion: id, ip: peticion.ip }, 'lectura_de_cuerpo');

      if (cuerpo === undefined) return respuesta.code(404).send({ error: 'cuerpo_no_disponible' });

      return respuesta.send({ idCorrelacion: id, cuerpo });
    });

    // Lectura de lo que se rechazo. Exige la misma clave que el ingreso.
    app.get('/diagnostico', async (peticion, respuesta) => {
      if (!diagnostico) {
        return respuesta.code(404).send({ error: 'diagnostico_apagado' });
      }

      return respuesta.send({ total: diagnostico.total(), rechazos: diagnostico.leer() });
    });

    app.post('/reclamos', async (peticion, respuesta) => {
      // Del cuerpo crudo de GHL al reclamo limpio: forma, seleccion por nombre,
      // formato de cada campo y existencia en el catalogo oficial de MG.
      const ingesta = procesarPayloadGhl(peticion.body, entorno.ZOHO_VALORES_CANONICOS);

      if (!ingesta.ok) {
        // La forma no expone valores: dice si el cuerpo llego vacio, envuelto o
        // con otros nombres, que es lo que hace falta para diagnosticar.
        const forma = formaDelCuerpo(peticion.body);

        peticion.log.warn(
          { idCorrelacion: String(peticion.id), forma, campos: ingesta.errores },
          'reclamo_rechazado_en_ingesta',
        );

        diagnostico?.registrar({
          idCorrelacion: String(peticion.id),
          forma,
          campos: ingesta.errores,
          cuerpoRecibido: peticion.cuerpoCrudo ?? '',
        });

        // Se devuelven nombres de campo y motivo, nunca el valor recibido.
        peticion.ejecucion = {
          resultado: 'entrada_invalida',
          detalle: { forma, campos: ingesta.errores },
        };

        return respuesta.code(400).send({ error: 'entrada_invalida', forma, campos: ingesta.errores });
      }

      const reclamo = ingesta.reclamo;
      const idCorrelacion = String(peticion.id);
      // Lo que mgAPI resolvio. Viaja en toda respuesta, incluso si Zoho falla:
      // asi GHL distingue "no te entendi" de "te entendi y Zoho no respondio".
      // Las advertencias no bloquean: viajan para que el dato raro se pueda
      // corregir despues, en vez de perderse junto con el reclamo.
      // Se juntan los dos origenes: formato dudoso y valor fuera del catalogo.
      const avisos = [...ingesta.avisos, ...advertencias(reclamo)];
      const mgapi = {
        estado: 'procesado',
        // Lo que viaja a Zoho, no el valor del catalogo: es lo que hay que mirar
        // cuando la funcion de Zoho se queja de un dato.
        interpretado: resumenInterpretado(reclamo),
        ...(entorno.ZOHO_VALORES_CANONICOS ? {} : { segunCatalogo: ingesta.canonico }),
        ...(avisos.length > 0 ? { advertencias: avisos } : {}),
      };

      if (avisos.length > 0) {
        peticion.log.warn(
          { idCorrelacion: String(peticion.id), advertencias: avisos },
          'reclamo_aceptado_con_advertencias',
        );
      }
      // Con "completa" se le devuelve a GHL la respuesta de Zoho tal cual llego.
      const reenviarRespuesta = entorno.ZOHO_RESPUESTA_A_GHL === 'completa';

      if (!consumirPresupuesto()) {
        peticion.log.error({ idCorrelacion }, 'presupuesto_diario_agotado');
        peticion.ejecucion = { resultado: 'presupuesto_agotado', detalle: { avisos } };

        return respuesta.code(429).send({ error: 'presupuesto_agotado' });
      }

      const resultado = await enviar(reclamo, idCorrelacion);

      const base = { avisos, interpretado: mgapi.interpretado };

      if (resultado.ok && resultado.simulado) {
        peticion.ejecucion = { resultado: 'simulado', detalle: base };

        // Modo sin Zoho: se devuelve lo que se le habria enviado, para poder
        // revisar el resultado de la validacion y la limpieza desde GHL.
        return respuesta.code(200).send({
          estado: 'simulado',
          idCorrelacion,
          mgapi,
          zoho: { estado: 'no_consultado', motivo: 'UPSTREAM_ACTIVO=false' },
          seHabriaEnviado: mapearAZoho(reclamo),
        });
      }

      if (resultado.ok) {
        const zoho = interpretarRespuestaZoho(resultado.datos);

        peticion.ejecucion = {
          resultado: 'recibido',
          detalle: { ...base, zoho: { codigo: zoho.codigo, detalle: acotar(JSON.stringify(zoho.detalle)) } },
        };

        return respuesta.code(200).send({
          estado: 'recibido',
          idCorrelacion,
          mgapi,
          zoho: {
            estado: 'aceptado',
            codigo: zoho.codigo,
            detalle: zoho.detalle,
            ...(reenviarRespuesta ? { respuesta: resultado.datos } : {}),
          },
        });
      }

      if (!resultado.reintentable) {
        peticion.ejecucion = {
          resultado: 'reclamo_rechazado',
          detalle: {
            ...base,
            zoho: { codigo: resultado.codigoZoho ?? 'sin_codigo', detalle: acotar(resultado.detalle) },
          },
        };
        peticion.log.warn({ idCorrelacion, detalle: resultado.detalle }, 'reclamo_rechazado_por_api_externa');

        return respuesta.code(422).send({
          error: 'reclamo_rechazado',
          idCorrelacion,
          mgapi,
          zoho: {
            estado: 'rechazado',
            codigo: resultado.codigoZoho ?? 'sin_codigo',
            // Aqui es donde mas sirve: es lo que explica por que Zoho rechazo.
            ...(reenviarRespuesta && resultado.datosZoho !== undefined
              ? { respuesta: resultado.datosZoho }
              : {}),
          },
        });
      }

      cola.encolar(reclamo, idCorrelacion);
      peticion.ejecucion = {
        resultado: 'encolado',
        detalle: { ...base, motivo: acotar(resultado.detalle) },
      };
      peticion.log.warn({ idCorrelacion, detalle: resultado.detalle }, 'api_externa_no_disponible');

      return respuesta.code(202).send({
        estado: 'encolado',
        idCorrelacion,
        mgapi,
        zoho: { estado: 'no_disponible', motivo: 'se reintenta desde la cola' },
      });
    });
  };
}
