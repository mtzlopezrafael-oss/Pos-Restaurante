// Copias de respaldo: la que se saca al estrenar version y la limpieza de las viejas.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

// Deja las `keep` copias mas recientes de un tipo (las que empiezan con
// `prefix`) y borra las demas. "Mas reciente" es por fecha del archivo, no
// por nombre: en el nombre va la version, y "0.1.10" ordenado como texto
// queda antes que "0.1.9".
function pruneBackups(folder, prefix, keep) {
  const files = fs
    .readdirSync(folder)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.db'))
    .map((name) => ({ name, time: fs.statSync(path.join(folder, name)).mtimeMs }))
    .sort((a, b) => b.time - a.time || (a.name < b.name ? 1 : -1));
  for (const file of files.slice(keep)) fs.unlinkSync(path.join(folder, file.name));
}

// Al estrenar version (instalada a mano o por actualizacion automatica) se
// guarda una copia de la base tal como estaba, ANTES de que el codigo nuevo
// la toque.
//
//   rawDb              la base ya abierta, sin migrar todavia
//   pendingMigrations  cuantas migraciones va a aplicar esta version
//
// Regresa { previous, warning }:
//   previous  la version que corria antes, o null si es la misma de siempre
//   warning   texto para mostrar si la copia no se pudo sacar
//
// Si la copia falla y hay migraciones pendientes, lanza un error: el codigo
// nuevo esta a punto de cambiar la base y no quedaria copia de como estaba.
// Sin migraciones pendientes la base no va a cambiar de forma, asi que se
// sigue, se avisa y se reintenta en el siguiente arranque.
function backupBeforeVersion({ dataDir, version, rawDb, pendingMigrations }) {
  const marker = path.join(dataDir, 'last-version.txt');
  let previous = null;
  try {
    previous = fs.readFileSync(marker, 'utf8').trim();
  } catch (error) {
    // primera vez que corre una version con este control
  }
  if (previous === version) return { previous: null, warning: null };

  try {
    const folder = path.join(dataDir, 'backups');
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, `antes-de-${version}-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
    rawDb.prepare('VACUUM INTO ?').run(file); // copia completa y consistente
    // Se abre la copia y se revisa: un respaldo que no abre no es respaldo.
    const copy = new Database(file, { readonly: true });
    try {
      if (copy.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('la copia no pasó la revisión de SQLite');
    } finally {
      copy.close();
    }
    pruneBackups(folder, 'antes-de-', 5);
  } catch (error) {
    console.error('No se pudo respaldar antes de estrenar version:', error);
    if (pendingMigrations > 0) {
      throw new Error(
        `No se pudo guardar la copia de seguridad antes de actualizar la base de datos (${error.message}). ` +
          'La base no se modificó. Libera espacio en el disco y vuelve a abrir el programa.'
      );
    }
    // Sin escribir el marcador: en el siguiente arranque se intenta de nuevo.
    return { previous, warning: `No se pudo guardar la copia de seguridad previa a la versión ${version}. Revisa el espacio en el disco.` };
  }
  fs.writeFileSync(marker, version); // solo con la copia ya hecha y revisada
  return { previous, warning: null };
}

module.exports = { pruneBackups, backupBeforeVersion };
