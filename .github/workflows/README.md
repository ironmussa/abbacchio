# GitHub Actions Workflows

Este directorio contiene los workflows de CI/CD para Abbacchio.

## Publicar todo con un tag

Todos los paquetes llevan la misma versión. Un tag publica todo con esa versión.

```bash
# 1. Sube la versión en todos los paquetes (patch, minor, major o x.y.z)
bun scripts/bump-version.js patch
bun install

# 2. Commit y tag
git commit -am "chore: release v0.3.2"
git tag v0.3.2
git push origin master v0.3.2
```

Un push a `master` sin tag no publica nada.

## Workflows

| Workflow    | Archivo       | Trigger              | Qué hace                                            |
| ----------- | ------------- | -------------------- | --------------------------------------------------- |
| **CI**      | `ci.yml`      | Push y PR a `master` | Build, lint, formato y tests                        |
| **Release** | `release.yml` | Tag `v*`             | Publica npm, PyPI y la app de escritorio            |
| **Release** | `release.yml` | Manual (Actions)     | Ensayo: compila y empaqueta todo, sin publicar nada |

## Qué hace el release

```
git push origin v0.3.2
        │
        ▼
     verify ── todas las versiones deben ser 0.3.2; si no, se detiene aquí
        │
   ┌────┼──────────────┐
   ▼    ▼              ▼
  npm  pypi         desktop
   │    │              │
   ▼    ▼              ▼
npmjs  PyPI      GitHub Releases
```

Antes de publicar corren dos jobs: `verify` (todas las versiones coinciden con el tag) y `checks` (build, lint, formato y tests, los mismos del CI). Si alguno falla, no se publica nada.

| Paquete                        | Registro        | Orden                  |
| ------------------------------ | --------------- | ---------------------- |
| `@abbacchio/otlp-core`         | npm             | Primero                |
| `@abbacchio/transport`         | npm             | Después de `otlp-core` |
| `@abbacchio/browser-transport` | npm             | Después de `otlp-core` |
| `@abbacchio/api`               | npm             |                        |
| `@abbacchio/mcp`               | npm             |                        |
| `abbacchio-transport`          | PyPI            |                        |
| App de escritorio              | GitHub Releases | Windows, macOS, Linux  |

Una versión que ya está en el registro se salta. Por eso, si el release falla a medias, se puede volver a ejecutar el mismo workflow (**Re-run failed jobs**) sin cambiar el tag.

## Configuración requerida

### Trusted publishing (npm y PyPI)

No hay tokens. npm y PyPI confían en este repositorio y en el archivo `release.yml`. Se configura una vez por paquete:

**npm** (en npmjs.com, en cada paquete: Settings → Trusted Publisher → GitHub Actions)

| Campo                | Valor         |
| -------------------- | ------------- |
| Organization or user | `ironmussa`   |
| Repository           | `abbacchio`   |
| Workflow filename    | `release.yml` |
| Environment          | (vacío)       |

Los cinco paquetes: `@abbacchio/otlp-core`, `@abbacchio/transport`, `@abbacchio/browser-transport`, `@abbacchio/api`, `@abbacchio/mcp`.

npm solo deja configurar un paquete que ya existe. Para la primera versión de un paquete nuevo, el workflow usa el secreto `NPM_TOKEN` como respaldo: npm intenta primero trusted publishing y, si el paquete no lo tiene, usa el token.

El orden para un paquete nuevo:

1. Deja `NPM_TOKEN` en los secretos del repositorio (un token granular con permiso de escritura sobre el scope `@abbacchio`).
2. Publica con el tag. El paquete nuevo sale con el token.
3. Configura el trusted publisher del paquete en npmjs.com.
4. Cuando los cinco paquetes lo tengan, borra `NPM_TOKEN`. Desde ahí todo se publica sin token.

Los paquetes no se pueden compilar en Windows (`tsrs` no tiene binario para esa plataforma), así que publicar a mano desde una máquina Windows no es una opción.

**PyPI** (en pypi.org, proyecto `abbacchio-transport`: Settings → Publishing)

| Campo            | Valor         |
| ---------------- | ------------- |
| Owner            | `ironmussa`   |
| Repository name  | `abbacchio`   |
| Workflow name    | `release.yml` |
| Environment name | (vacío)       |

Los valores distinguen mayúsculas de minúsculas. Si se renombra `release.yml` o el repositorio cambia de organización, hay que actualizar ambos registros.

El campo `repository.url` de cada `package.json` debe ser `https://github.com/ironmussa/abbacchio`: npm lo compara con el repositorio que publica.

### Secretos (Settings → Secrets and variables → Actions)

| Secreto                              | Requerido | Descripción                                |
| ------------------------------------ | --------- | ------------------------------------------ |
| `TAURI_SIGNING_PRIVATE_KEY`          | No        | Clave para firmar actualizaciones de Tauri |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | No        | Password de la clave                       |

`NPM_TOKEN` solo hace falta para la primera versión de un paquete nuevo (ver arriba). Con los cinco paquetes en trusted publishing, se borra.

## Ensayo sin publicar

1. Ve a **Actions → Release**
2. Click **"Run workflow"**

Compila y empaqueta los paquetes de npm y de Python sin publicarlos. No compila la app de escritorio.

## Artefactos de escritorio

| Plataforma          | Archivos                                 |
| ------------------- | ---------------------------------------- |
| Windows             | `Abbacchio_x.x.x_x64-setup.exe`, `.msi`  |
| macOS Intel         | `Abbacchio_x.x.x_x64.dmg`                |
| macOS Apple Silicon | `Abbacchio_x.x.x_aarch64.dmg`            |
| Linux               | `Abbacchio_x.x.x_amd64.AppImage`, `.deb` |

## Troubleshooting

### El job `verify` falla

Algún archivo tiene otra versión que el tag. El log dice cuál. Corre `bun scripts/bump-version.js <versión>`, haz commit y mueve el tag a ese commit.

### npm responde 404 o 403 al publicar

- El paquete no tiene trusted publisher, o algún campo no coincide exactamente (`ironmussa`, `abbacchio`, `release.yml`).
- El paquete nunca se ha publicado y falta el secreto `NPM_TOKEN` para su primera versión (ver arriba).
- `repository.url` del `package.json` no apunta a `ironmussa/abbacchio`.

### PyPI rechaza la publicación

El trusted publisher del proyecto no apunta a `ironmussa/abbacchio` con `release.yml`.

### Build de Tauri falla

- Revisa los logs en Actions
- Verifica que `bun.lock` esté actualizado

## Links útiles

- [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers)
- [PyPI Trusted Publishing](https://docs.pypi.org/trusted-publishers/)
- [Tauri GitHub Action](https://github.com/tauri-apps/tauri-action)
