# Instalar Codelexa en Alexa

Esta guía deja la skill privada **Codex** conectada con la sesión OAuth de ChatGPT/Codex de tu PC y con un chat visible en Codex Desktop.

## 1. Requisitos

- Windows 10/11.
- Node.js 18 o superior.
- Codex Desktop instalado e iniciado con tu cuenta de ChatGPT.
- La app Alexa usando la misma cuenta de Amazon que autorizaste en ASK CLI.
- Internet y la PC encendida mientras uses Codelexa.

## 2. Preparar el proyecto

Descomprimí el ZIP, abrí PowerShell dentro de la carpeta y ejecutá:

```powershell
npm ci
```

Comprobá el OAuth real de Codex:

```powershell
npx --no-install codex login status
```

Debe decir:

```text
Logged in using ChatGPT
```

Si no estás autenticado:

```powershell
npx --no-install codex login
```

No copies `auth.json`, access tokens ni refresh tokens dentro del proyecto o de Alexa.

## 3. Instalar Cloudflare Tunnel

Si `cloudflared` no está instalado:

```powershell
winget install --id Cloudflare.cloudflared --exact --accept-package-agreements --accept-source-agreements
```

Codelexa usa un quick tunnel HTTPS sólo como relay entre Amazon y `127.0.0.1:4090`. Codex, el OAuth y App Server siguen estando únicamente en tu PC.

## 4. Autorizar Amazon / ASK CLI

Una sola vez por PC/perfil:

```powershell
npx --yes ask-cli@2.30.7 configure
```

Iniciá sesión con la misma cuenta de Amazon que usa Alexa y aceptá el consentimiento. No hace falta configurar AWS porque Codelexa usa un endpoint HTTPS propio.

## 5. Habilitar la skill privada de desarrollo

La skill ya está vinculada en `.ask/config` como **Codex**. En Alexa Developer Console, abrí **Codex → Test** y confirmá que el testing esté en **Development**.

En la app Alexa, si todavía no aparece habilitada:

1. Abrí **Más → Skills y juegos**.
2. Entrá a **Tus Skills**.
3. Abrí la sección **Dev / Desarrollo**.
4. Elegí **Codex**.
5. Tocá **Habilitar para usar** si aparece esa opción.

La ubicación o el texto exacto puede variar ligeramente según la versión de la app Alexa.

## 6. Configuración automática

Ejecutá:

```powershell
npm run setup:alexa
```

El script hace automáticamente lo siguiente:

- toma el Skill ID vinculado al proyecto;
- ejecuta una simulación ASK privada;
- obtiene el `Alexa userId` real de tu cuenta;
- crea la allowlist local sin dejar el endpoint abierto a otros usuarios;
- configura `gpt-5.6-luna`, esfuerzo `low` y servicio `priority` para voz;
- crea o reutiliza el chat `Codelexa - Alexa Voice Chat`;
- guarda todo en `.env`, que está ignorado por Git.

Si creó un chat nuevo, cerrá y volvé a abrir Codex Desktop **una sola vez** para que aparezca en la barra lateral.

## 7. Arrancar Codelexa

Cada vez que quieras usar Alexa con Codex:

```powershell
npm run start:alexa
```

Esperá hasta ver:

```text
[codelexa] Alexa endpoint updated successfully.
[codelexa] Ready. Say: "Alexa, abre Codex".
```

No necesitás copiar URLs ni editar la Alexa Developer Console al reiniciar. El launcher:

- inicia el worker;
- crea un HTTPS quick tunnel;
- prueba el tunnel públicamente;
- descarta automáticamente candidatos defectuosos;
- actualiza el endpoint de la skill en Amazon;
- espera a que Amazon termine el update.

Dejá esa ventana de PowerShell abierta. `Ctrl+C` detiene Codelexa y el tunnel.

## 8. Cómo hablarle

Para abrir la skill:

```text
Alexa, abre Codex
```

Después podés decir, por ejemplo:

```text
habla sobre mi proyecto
explica cómo funciona este error
ayúdame con la arquitectura del backend
continúa nuestra conversación sobre la autenticación
```

También funciona en una sola frase:

```text
Alexa, abre Codex y habla sobre mi proyecto
```

La conversación continúa en el mismo thread `Codelexa - Alexa Voice Chat`.

## 9. Si una respuesta tarda demasiado

La mayoría de los turnos cortos entran directamente en la ventana de Alexa. Si Codex tarda más, Alexa dice:

```text
Codex sigue pensando. En unos segundos decime qué respondió Codex.
```

No repitas la pregunta. Esperá unos segundos y decí:

```text
qué respondió Codex
```

o, si la skill ya se cerró:

```text
Alexa, abre Codex y qué respondió Codex
```

Alexa leerá la respuesta que terminó en el mismo thread.

## 10. Codex Desktop

El historial aparece como:

```text
Codelexa - Alexa Voice Chat
```

Para la menor latencia, no lo dejes seleccionado/abierto en Desktop mientras hablás con Alexa. Si lo abrís, Codelexa detecta que Desktop es el writer y cambia automáticamente al fallback por cola; sigue funcionando, pero puede tardar más.

## 11. Comprobaciones rápidas

Tests locales:

```powershell
npm test
npm audit --omit=dev
```

Estado local mientras `start:alexa` está corriendo:

```powershell
curl http://127.0.0.1:4090/alexa/health
```

Después del primer turno correcto, `daily_chat.runtime_status` debe ser `ok`.

## 12. Qué queda local y privado

- OAuth de ChatGPT/Codex: local al usuario Windows.
- Codex App Server: local; nunca se publica.
- `.env`: local e ignorado por Git.
- Alexa acepta sólo el Skill ID configurado y los `userId` de la allowlist.
- Sandbox de voz: `read-only`.
- Approval policy: `never`.
- Web search: deshabilitada para estos turnos.

El único servicio público es el endpoint HTTPS de Alexa que reenvía las solicitudes firmadas al worker local.
