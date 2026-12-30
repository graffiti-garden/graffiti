export const template = `<template id="graffiti-login">
  <div>
    <h1>Graffiti</h1>
    <p id="login-notice" role="status"></p>
  </div>

  <section class="login-screen" id="login-welcome">
    <ul>
      <li><button type="button" id="login-create" aria-describedby="change-provider">Create new account</button></li>
      <li><button type="button" class="secondary" id="login-choose" aria-describedby="change-provider">Log in to existing account</button></li>
    </ul>
    <a class="login-option" id="change-provider" href="#login-provider" title="Change account provider">
      Account provider: <span id="provider-host"></span> <span aria-hidden="true">›</span>
    </a>
  </section>

  <section class="login-screen" id="login-provider" hidden>
    <form aria-labelledby="provider-label">
      <label for="provider-choice" id="provider-label">Account provider</label>
      <div class="provider-select">
        <select id="provider-choice" name="provider">
          <option value="default"></option>
          <option value="handle">No provider: log in with handle</option>
          <option value="custom">✱ Enter your own…</option>
        </select>
      </div>
      <div class="login-field">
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
      <input type="text" id="username" name="username" placeholder="you.example.com" autocomplete="username"
        autocapitalize="none" autocorrect="off" spellcheck="false" aria-errormessage="handle-error" required>
      <button type="submit">Log in</button>
    </form>
    <p id="handle-error" role="alert" hidden>
      Could not find that handle. Check the spelling or <a href="#login-provider">log in with a provider</a>.
    </p>
    <a class="login-option" href="#login-provider">Log in with a provider <span aria-hidden="true">›</span></a>
  </section>

  <footer class="login-branding">
    This application is built with <a href="https://graffiti.garden" target="_blank" rel="noopener">Graffiti</a>.
  </footer>

  <style>
    .login-screen:not([hidden]) { display: grid; gap: 1em; }
    .login-field { display: grid; gap: .4em; }
    .login-field:has(input:disabled) { display: none; }
    .login-option, .login-back, .login-branding, #login-notice, #handle-error { font-size: .8em; line-height: 1.5; }
    #login-notice { margin-block-start: .65em; color: var(--frontfaded); text-align: center; overflow-wrap: anywhere; }
    .graffiti-modal .login-screen .login-option {
      justify-self: center; text-align: center; min-block-size: 24px; overflow-wrap: anywhere;
      color: var(--frontfaded); text-decoration: none; text-underline-offset: .2em;
      &:is(:hover, :focus-visible) { color: var(--front); text-decoration: underline; }
      &:focus-visible { outline-offset: .15em; }
    }
    .graffiti-modal .login-branding {
      margin-block-start: auto; color: var(--frontfaded); text-align: center;
    }
    #login-provider:not([hidden]) ~ .login-branding,
    #handle-error:not([hidden]) + .login-option,
    #login-notice:empty { display: none; }
    .login-back a, #handle-error a { text-decoration: underline; text-underline-offset: .15em; }
    #provider-choice {
      width: 100%; min-width: 0; padding: .5em .75em; cursor: pointer;
      font: inherit; line-height: 1.2; align-items: center;
      border: 2px solid var(--emph); border-radius: 1rem; color: black; background: var(--front);
    }
    #provider-choice:open { border-radius: 1rem 1rem 0 0; }
    @media (hover: hover) {
      :is(.provider-select:hover #provider-choice, #provider-choice:open) {
        box-shadow: inset 0 0 0 2px var(--emph);
      }
    }
    @media (forced-colors: none) {
      .provider-select { position: relative; }
      #provider-choice { appearance: none; padding-inline-end: 2em; }
      .provider-select::after {
        content: ""; position: absolute; top: 50%; inset-inline-end: .8em; pointer-events: none;
        width: .55em; height: .55em; border: solid black; border-width: 0 2px 2px 0;
        transform: translateY(-75%) rotate(45deg);
      }
    }
    @media (hover: hover) and (forced-colors: none) {
      @supports (appearance: base-select) {
        #provider-choice, #provider-choice::picker(select) { appearance: base-select; }
        #provider-choice::picker-icon { display: none; }
        #provider-choice::picker(select) {
          border: 2px solid var(--emph); border-top: 0; border-radius: 0 0 1rem 1rem;
          background: var(--front); color: black;
        }
        #provider-choice option { cursor: pointer; padding: .4em .6em; }
        #provider-choice option:hover { background: Highlight; color: HighlightText; }
        #provider-choice option:focus-visible { outline: 2px solid currentColor; outline-offset: -3px; }
      }
    }
    @media (max-width: 600px) {
      .graffiti-modal[open] { font-size: 1.125rem; }
      .graffiti-modal[open] main { gap: 1.5em; }
      .login-screen :is(button, input, select) { min-height: 48px; }
    }
    @media (max-width: 360px) {
      .provider-select { font-size: 1rem; }
      #provider-choice { padding-inline-start: .5em; }
    }
    @media (pointer: coarse) {
      .login-screen .login-option, .login-back a { display: inline-block; padding-block: .5em; }
    }
  </style>
</template>`;
