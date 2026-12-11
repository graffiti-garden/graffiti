export const template = `<template id="graffiti-login">
  <div>
    <h1>Graffiti Log&nbsp;In</h1>
    <p id="login-notice" role="status"></p>
  </div>

  <section class="login-screen" id="login-welcome">
    <ul>
      <li><button type="button" id="login-create" aria-describedby="change-provider">Create new account</button></li>
      <li><button type="button" class="secondary" id="login-choose" aria-describedby="change-provider">Log in to existing account</button></li>
    </ul>
    <nav class="login-options" aria-label="More login options">
      <a id="change-provider" href="#login-provider" title="Change account provider">
        Account provider: <span id="provider-host"></span> <span aria-hidden="true">›</span>
      </a>
      <a id="use-handle" href="#login-handle">Log in with handle</a>
    </nav>
  </section>

  <section class="login-screen" id="login-provider" hidden>
    <form aria-labelledby="provider-label">
      <label for="provider-choice" id="provider-label">Account provider</label>
      <select id="provider-choice" name="provider">
        <option value="default"></option>
        <option value="custom">✱ Enter your own…</option>
      </select>
      <div class="login-field" id="custom-provider" hidden>
        <label for="provider-address">Provider address</label>
        <input type="text" id="provider-address" name="address" inputmode="url"
          placeholder="provider.example" autocomplete="url" autocapitalize="none" autocorrect="off" spellcheck="false" required disabled>
      </div>
      <button type="submit">Change account provider</button>
    </form>
    <p class="login-back"><a href="#login-welcome">← Back</a></p>
  </section>

  <section class="login-screen" id="login-handle" hidden>
    <form aria-labelledby="handle-label">
      <label for="username" id="handle-label">Graffiti handle</label>
      <input type="text" id="username" name="username" autocomplete="username"
        autocapitalize="none" autocorrect="off" spellcheck="false" aria-errormessage="handle-error" required>
      <button type="submit">Log in</button>
    </form>
    <p id="handle-error" role="alert" hidden>
      Could not find that handle. Check the spelling or <a href="#login-welcome">go back to choose your account via your account provider</a>.
    </p>
    <p class="login-back"><a href="#login-welcome">← Back</a></p>
  </section>

  <footer class="login-branding">
    This application is built with <a href="https://graffiti.garden" target="_blank" rel="noopener">Graffiti</a>.
  </footer>

  <style>
    .login-screen, .login-field { display: grid; }
    .login-screen { gap: 1em; }
    .login-field { gap: .4em; }
    .login-options, .login-back, .login-branding, #login-notice, #handle-error { font-size: .8em; line-height: 1.5; }
    #login-notice { margin-block-start: .65em; color: var(--frontfaded); text-align: center; overflow-wrap: anywhere; }
    .login-options {
      display: grid; justify-items: center; gap: .25em; text-align: center;
    }
    #login-welcome .login-options a {
      max-inline-size: 100%; min-block-size: 24px; overflow-wrap: anywhere;
      color: var(--frontfaded); text-decoration: none; text-underline-offset: .2em;
    }
    #login-welcome .login-options a:is(:hover, :focus-visible) {
      color: var(--front); text-decoration: underline;
    }
    .login-options a:focus-visible { outline-offset: .15em; }
    .graffiti-modal .login-branding {
      margin-block-start: auto; color: var(--frontfaded); text-align: center;
    }
    #login-welcome[hidden] ~ .login-branding { display: none; }
    .login-back a, #handle-error a { text-decoration: underline; text-underline-offset: .15em; }
    .login-screen[hidden], .login-field[hidden], #login-notice:empty, #handle-error[hidden] { display: none; }
    #provider-choice {
      width: 100%; min-width: 0; font: inherit; padding: .5em .75em;
      border: 2px solid var(--emph); border-radius: 1rem; color: black; background: var(--front);
    }
    @media (max-width: 600px) {
      .graffiti-modal[open] { font-size: 1.125rem; }
      .graffiti-modal[open] main { gap: 1.5em; }
      .login-screen :is(button, input, select) { min-height: 48px; }
    }
    @media (pointer: coarse) {
      .login-options a, .login-back a { display: inline-block; padding-block: .5em; }
    }
  </style>
</template>`;
