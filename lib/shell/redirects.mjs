// Redirections and here-documents of the shell parser. These are methods of the parser in lib/shell/parse.mjs, which adds
// them to its prototype.

export const redirectMethods = {
  /** A redirection at this point, or null. The target of a here-document is its delimiter. */
  tryRedirect() {
    if (this.dialect === 'zsh' && this.at() === '<' && this.numericGlob()) return null;
    const save = this.pos;
    let fd = '';
    if (this.at() === '{') {
      const match = /^\{[A-Za-z_][A-Za-z0-9_]*\}(?=[<>])/.exec(this.text.slice(this.pos, this.pos + 70));
      if (match) { fd = match[0]; this.pos += fd.length; }
    }
    while (/[0-9]/.test(this.at() ?? '') && !fd) { fd += this.at(); this.pos++; }
    const ops = ['&>>', '&>', '<<<', '<<-', '<<', '<>', '<&', '<', '>>', '>&', '>|', '>!', '>'];
    const op = ops.find((item) => this.startsWith(item));
    if (!op || (op === '<' && this.at(1) === '(') || (op === '>' && this.at(1) === '(')) { this.pos = save; return null; }
    this.pos += op.length;
    this.skipBlanks();
    if (op === '<<' || op === '<<-') {
      const delimiterStart = this.pos;
      const word = this.readWord();
      if (!word) { this.error('The here-document has no delimiter.'); return { op, fd, target: null }; }
      const raw = this.text.slice(delimiterStart, this.pos);
      const redirect = { op, fd, target: word, heredoc: { quoted: /['"\\]/.test(raw) } };
      this.pending.push({ delimiter: raw.replace(/\\(.)/g, '$1').replace(/['"]/g, ''), strip: op === '<<-', pos: delimiterStart, redirect });
      this.heredocCount++;
      return redirect;
    }
    const target = this.readWord();
    if (!target) this.error(`The redirection "${op}" has no target.`);
    return { op, fd, target };
  },

  /**
   * The bodies of the pending here-documents, which start on the line after their command. An unquoted body expands
   * `$(...)` and backquotes, so their commands count. A body with a quoted delimiter is text.
   */
  readHeredocs() {
    const pending = this.pending; this.pending = [];
    for (const doc of pending) {
      const bodyStart = this.pos;
      let found = false, bodyEnd = this.text.length;
      while (this.pos < this.text.length) {
        const end = this.text.indexOf('\n', this.pos), stop = end < 0 ? this.text.length : end;
        let line = this.text.slice(this.pos, stop).replace(/\r$/, '');
        if (doc.strip) line = line.replace(/^\t+/, '');
        if (line === doc.delimiter) { bodyEnd = this.pos; this.pos = end < 0 ? this.text.length : end + 1; found = true; break; }
        this.pos = end < 0 ? this.text.length : end + 1;
      }
      if (!found) this.error(`The here-document "${doc.delimiter}" has no end line.`, doc.pos);
      if (found && doc.redirect.heredoc.quoted && this.dialect === 'bats') doc.redirect.heredoc.body = this.text.slice(bodyStart, bodyEnd);
      if (!doc.redirect.heredoc.quoted) {
        const after = this.pos;
        doc.redirect.heredoc.words = this.expansionsIn(this.text.slice(bodyStart, bodyEnd), bodyStart);
        this.pos = after;
      }
    }
  },
};
