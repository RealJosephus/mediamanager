import type { PluginConfigurationPage } from '@mediamanager/plugin-sdk/plugin-context';

// The hosted dashboard loads an AMD constructor for __plugin/ resources.
// Both resources are public. The controller reads the authenticated user's
// server on demand and never embeds stored subscription URLs in the document.
export const setup: PluginConfigurationPage = {
  name: 'xmltv', resourceOnly: true, displayName: 'XmlTV',
  content: `<div data-role="page" class="view page type-interior" data-title="XmlTV" data-controller="__plugin/xmltv-setup.js">
  <div class="content-primary">
    <form class="xmltv-setup">
      <fieldset disabled>
        <legend>XmlTV</legend>
        <label class="inputContainer">Server path or URL
          <input is="emby-input" type="password" name="location" autocomplete="off" required>
        </label>
        <label class="inputContainer">User-Agent
          <input is="emby-input" type="password" name="agent" autocomplete="off">
        </label>
        <label class="checkboxContainer"><input type="checkbox" name="clearAgent">Remove custom User-Agent</label>
        <label class="inputContainer">Movie prefix<input is="emby-input" name="prefix"></label>
        <div class="categories"></div>
        <label class="checkboxContainer"><input type="checkbox" name="all">Use for all tuners</label>
        <div class="tuners"></div>
        <button is="emby-button" class="raised button-submit block" type="submit">Save guide</button>
      </fieldset>
      <output role="status" aria-live="polite"></output>
    </form>
  </div>
</div>`,
};

export const controller: PluginConfigurationPage = {
  name: 'xmltv-setup.js', resourceOnly: true, contentType: 'application/javascript',
  content: `define([], function () {
  return function XmlTvSetup(view, params) {
    const client = this.getApiClient();
    const form = view.querySelector('.xmltv-setup');
    const field = name => form.elements.namedItem(name);
    const group = form.querySelector('fieldset');
    const result = form.querySelector('output');
    const tuners = form.querySelector('.tuners');
    const categories = { MovieCategories: 'Movies', KidsCategories: 'Kids', NewsCategories: 'News', SportsCategories: 'Sports' };
    const read = () => client.getNamedConfiguration('livetv');
    const find = (config, id) => config.ListingProviders.find(item => item.Id === id && item.Type.toLowerCase() === 'xmltv');
    let original, hosts;
    function row(parent, label, name, type, value) {
      const container = document.createElement('label');
      const input = document.createElement('input');
      input.name = name;
      input.type = type;
      input.value = value;
      container.className = type === 'checkbox' ? 'checkboxContainer' : 'inputContainer';
      if (type !== 'checkbox') input.setAttribute('is', 'emby-input');
      container.append(document.createTextNode(label + ' '), input);
      parent.append(container);
      return input;
    }
    function show(info, config) {
      if (!info) throw Error();
      original = info;
      hosts = config.TunerHosts;
      field('location').required = !info.Id;
      for (const key of ['location', 'agent']) {
        field(key).value = '';
        field(key).placeholder = info.Id ? 'Leave blank to keep the current value' : '';
      }
      field('clearAgent').checked = false;
      field('prefix').value = info.MoviePrefix || '';
      const list = form.querySelector('.categories');
      list.replaceChildren();
      for (const [key, label] of Object.entries(categories)) {
        row(list, label + ' (separate with |)', key, 'text', (info[key] || []).join('|'));
      }
      field('all').checked = info.EnableAllTuners;
      tuners.replaceChildren();
      for (const host of hosts) {
        const input = row(tuners, host.FriendlyName || host.Type + ' ' + host.Id, 'host', 'checkbox', host.Id);
        input.checked = (info.EnabledTuners || []).includes(host.Id);
      }
      tuners.hidden = field('all').checked;
      group.disabled = false;
    }
    field('all').addEventListener('change', () => { tuners.hidden = field('all').checked; });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (group.disabled || !original) return;
      const all = field('all').checked;
      const selected = all ? [] : Array.from(tuners.querySelectorAll('input:checked'), item => item.value);
      if (!all && !selected.length) { result.textContent = 'Select a tuner.'; return; }
      const path = field('location').value.trim() || original.Path;
      const agent = field('agent').value.trim();
      if (!path || (agent && field('clearAgent').checked)) { result.textContent = 'Check the path and User-Agent.'; return; }
      const data = Object.assign({}, original, { Type: 'xmltv', Path: path, EnableAllTuners: all, EnabledTuners: selected,
        MoviePrefix: field('prefix').value || null, UserAgent: field('clearAgent').checked ? null : agent || original.UserAgent || null });
      for (const key of Object.keys(categories)) data[key] = field(key).value.split('|').map(item => item.trim()).filter(Boolean);
      group.disabled = true;
      result.textContent = '';
      try {
        const config = await read();
        if (JSON.stringify(hosts) !== JSON.stringify(config.TunerHosts) ||
          (original.Id && JSON.stringify(original) !== JSON.stringify(find(config, original.Id)))) {
          result.textContent = 'The guide or tuners changed. Reopen this page.';
          return;
        }
        const saved = await client.ajax({ type: 'POST', url: client.getUrl('LiveTv/ListingProviders', { ValidateListings: true }),
          data: JSON.stringify(data), contentType: 'application/json', dataType: 'json' });
        if (!saved || !saved.Id || (original.Id && original.Id !== saved.Id)) throw Error();
        const current = await read();
        show(find(current, saved.Id), current);
        result.textContent = 'Guide saved.';
      } catch {
        result.textContent = 'Unable to confirm this change. Check the guide list before trying again.';
      } finally {
        field('location').value = field('agent').value = '';
      }
    });
    read().then(async config => {
      const info = params.id ? find(config, params.id) : await client.getJSON(client.getUrl('LiveTv/ListingProviders/Default'));
      show(info, config);
    }).catch(() => { result.textContent = 'Unable to load this guide.'; });
  };
});`,
};
