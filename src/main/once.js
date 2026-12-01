// Evita que una misma operacion se ejecute dos veces.
//
// La pantalla le pone una clave a cada cuenta (requestId). Si el mismo cobro
// llega otra vez con la misma clave y el mismo contenido (un doble toque que se
// colo, un reintento), aqui se reconoce y se regresa el resultado del primero
// en vez de crear otra venta y descontar el inventario de nuevo.
//
// La memoria vive en este proceso, no en la base de datos: protege mientras el
// programa esta abierto, que es cuando puede llegar un cobro repetido. No
// cubre un reintento hecho despues de cerrar y volver a abrir el programa.

// limit: cuantas operaciones recientes se recuerdan.
function createOnce(limit = 100) {
  const seen = new Map(); // clave -> { fingerprint, result (promesa) }

  // key: la clave de la operacion (sin clave no se recuerda nada).
  // fingerprint: texto con el contenido; misma clave con otro contenido es una
  //   operacion distinta y se ejecuta normal.
  // run: la funcion que hace el trabajo.
  return async function once(key, fingerprint, run) {
    if (typeof key !== 'string' || !key) return run();

    const previous = seen.get(key);
    if (previous && previous.fingerprint === fingerprint) {
      console.warn(`Operación repetida (${key}): se regresa el resultado de la primera.`);
      return previous.result;
    }

    // Se guarda la PROMESA, no el resultado: si la repeticion llega mientras
    // la primera sigue trabajando (imprimiendo el ticket), espera a la misma.
    const result = Promise.resolve().then(run);
    seen.set(key, { fingerprint, result });
    if (seen.size > limit) seen.delete(seen.keys().next().value); // se olvida la mas vieja

    try {
      return await result;
    } catch (error) {
      // Si fallo (caja cerrada, efectivo insuficiente) no quedo hecha: se
      // olvida para que el siguiente intento si se ejecute.
      const current = seen.get(key);
      if (current && current.result === result) seen.delete(key);
      throw error;
    }
  };
}

module.exports = { createOnce };
