/**
 * Platform checkboxes with the Android ABI radio pair nested under Android:
 *
 *   ◼ Android (Gradle release APK)
 *       ● arm64-v8a (all modern phones · smaller, faster build)
 *       ○ Universal (all 4 ABIs: …)
 *   ◻ iOS
 *
 * The pair shows only while Android is ticked. clack's multiselect has no
 * radio rows, so this draws on its Prompt base class with clack's own symbols.
 */

const { styleText } = require('node:util');
const { Prompt } = require('@clack/core');
const p = require('@clack/prompts');

/**
 * `platforms` / `abis`: [{ value, label, hint }]. Resolves
 * { platforms: [value…], abi } or clack's cancel symbol.
 */
async function selectPlatforms({ message, platforms, abis, initialAbi, input, output }) {
  let cursor = 0;
  let abi = initialAbi;
  const ticked = (value) => prompt.value.includes(value);
  const rows = () => platforms.flatMap((row) => (row.value === 'android' && ticked('android') ? [row, ...abis.map((a) => ({ ...a, abi: true }))] : [row]));

  /* Platform order, not tick order, so "Android, iOS" builds in that order. */
  const setTicked = (test) => {
    prompt.value = platforms.map((row) => row.value).filter(test);
    cursor = Math.min(cursor, rows().length - 1);
  };

  const drawRow = (row, active) => {
    const on = row.abi ? row.value === abi : ticked(row.value);
    const mark = row.abi ? [p.S_RADIO_ACTIVE, p.S_RADIO_INACTIVE] : [p.S_CHECKBOX_SELECTED, active ? p.S_CHECKBOX_ACTIVE : p.S_CHECKBOX_INACTIVE];
    const symbol = on ? styleText('green', mark[0]) : styleText(active ? 'cyan' : 'dim', mark[1]);
    const label = active ? row.label : styleText('dim', row.label);
    const hint = row.hint && (active || on) ? ` ${styleText('dim', `(${row.hint})`)}` : '';
    return `${row.abi ? '    ' : ''}${symbol} ${label}${hint}`;
  };

  const summary = () => prompt.value.map((v) => platforms.find((row) => row.value === v).label + (v === 'android' ? ` (${abis.find((a) => a.value === abi).label})` : '')).join(', ');

  const prompt = new Prompt(
    {
      input,
      output,
      validate: (value) => (value.length === 0 ? 'Please select at least one platform (press space to select).' : undefined),
      render() {
        const bar = (color) => styleText(color, p.S_BAR);
        const title = `${bar('gray')}\n${p.symbol(this.state)}  ${message}\n`;
        if (this.state === 'submit') return `${title}${bar('gray')}  ${styleText('dim', summary())}`;
        if (this.state === 'cancel') return `${title}${bar('gray')}  ${styleText(['strikethrough', 'dim'], summary())}`;
        const color = this.state === 'error' ? 'yellow' : 'cyan';
        const lines = rows().map((row, i) => `${bar(color)}  ${drawRow(row, i === cursor)}`);
        /* Built here, not with clack's formatInstructionFooter: its arguments
         * changed in @clack/prompts 1.9.0 ("o.join is not a function"). */
        const footer =
          this.state === 'error'
            ? [`${styleText(color, p.S_BAR_END)}  ${styleText(color, this.error)}`]
            : [`${bar(color)}  ${styleText('dim', p.MULTISELECT_INSTRUCTIONS.join(' • '))}`, styleText(color, p.S_BAR_END)];
        return `${title}${[...lines, ...footer].join('\n')}\n`;
      },
    },
    false,
  );
  prompt.value = [];

  prompt.on('cursor', (key) => {
    const count = rows().length;
    if (key === 'up' || key === 'left') cursor = (cursor - 1 + count) % count;
    else if (key === 'down' || key === 'right') cursor = (cursor + 1) % count;
    else if (key === 'space') {
      const row = rows()[cursor];
      if (row.abi) abi = row.value;
      else setTicked((v) => (v === row.value ? !ticked(v) : ticked(v)));
    }
  });
  /* Same shortcuts as clack's multiselect: a = all/none, i = invert. */
  prompt.on('key', (char) => {
    const all = prompt.value.length === platforms.length;
    if (char === 'a') setTicked(() => !all);
    if (char === 'i') setTicked((v) => !ticked(v));
  });

  const picked = await prompt.prompt();
  return p.isCancel(picked) ? picked : { platforms: picked, abi: picked.includes('android') ? abi : null };
}

module.exports = { selectPlatforms };
