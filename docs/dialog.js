const dialog = document.getElementById('dialog');
const form = dialog.querySelector('form');
const description = document.getElementById('dialog-description');
const field = document.getElementById('dialog-field');
const actions = document.getElementById('dialog-actions');
let queue = Promise.resolve();

export function ask({ title, text = '', input, content, readValue, choices, signal }) {
  const result = queue.then(() => {
    if (signal?.aborted) return null;
    return new Promise((resolve) => {
      document.getElementById('dialog-title').textContent = title;
      description.textContent = text;
      description.hidden = !text;
      field.replaceChildren(...(input || content ? [input || content] : []));
      actions.replaceChildren(...choices.map(([value, label]) => {
        const button = document.createElement('button');
        button.type = value ? 'submit' : 'button';
        button.value = value;
        button.textContent = label;
        if (!value) button.addEventListener('click', cancel);
        return button;
      }));

      const events = new AbortController();
      const options = { signal: events.signal };
      function finish(value) {
        events.abort();
        signal?.removeEventListener('abort', cancel);
        dialog.close();
        resolve(value);
      }
      function cancel() { finish(null); }

      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const choice = event.submitter?.value ?? choices[0][0];
        const value = readValue ? readValue(choice) : input ? input.value.trim() : choice;
        if (value) finish(value);
        else input?.focus();
      }, options);
      dialog.addEventListener('cancel', (event) => {
        event.preventDefault();
        cancel();
      }, options);
      signal?.addEventListener('abort', cancel, { once: true });
      // Focus Cancel for choices and destructive actions.
      const initial = input ?? actions.querySelector('button[type="button"]') ?? actions.firstElementChild;
      initial.autofocus = true;
      dialog.showModal();
    });
  });
  queue = result.catch(() => null);
  return result;
}

export function askName(title, name, signal) {
  const input = document.createElement('input');
  input.className = 'text-input';
  input.setAttribute('aria-label', '名前');
  input.required = true;
  input.maxLength = Math.max(255, name.length);
  input.value = name;
  return ask({ title, input, choices: [['save', '保存'], ['', 'キャンセル']], signal });
}
