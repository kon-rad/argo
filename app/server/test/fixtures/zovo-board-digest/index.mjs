/** @type {import('@secondbrain/contracts/addons').RegisterAddonV1} */
export async function register(addon) {
  if (!(await addon.storage.read('installed'))) {
    await addon.storage.write('installed', { initialized: true });
  }

  addon.command('list', (_args, caller) => caller.board.list());
  addon.route('/cards', async (_query, caller) => ({
    title: addon.settings.title,
    items: (await caller.board.list()).map(({ id, title, status }) => ({
      cardId: id, label: title, detail: status,
    })),
  }));
}
