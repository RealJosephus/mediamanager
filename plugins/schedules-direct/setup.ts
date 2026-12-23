import type { PluginConfigurationPage } from '@mediamanager/plugin-sdk/plugin-context';

// The dashboard loads these public resources before it invokes the controller
// with its own authenticated API client. Never render account credentials.
export const setup: PluginConfigurationPage = {
  name: 'schedules-direct', resourceOnly: true, displayName: 'Schedules Direct',
  content: `<div data-role="page" class="view page type-interior" data-title="Schedules Direct" data-controller="__plugin/schedules-direct-setup.js">
  <div class="content-primary schedules-direct-setup">
    <form class="account">
      <fieldset disabled>
        <legend>Schedules Direct</legend>
        <p class="saved-account" hidden>An account is saved. Enter both fields only to change the sign-in details.</p>
        <label class="inputContainer">Username<input is="emby-input" name="user" autocomplete="off" required></label>
        <label class="inputContainer">Password<input is="emby-input" type="password" name="password" autocomplete="new-password" required></label>
        <button is="emby-button" class="raised button-submit block" type="submit">Verify and save account</button>
      </fieldset>
    </form>
    <form class="search" hidden>
      <fieldset disabled>
        <legend>Find a lineup</legend>
        <label class="selectContainer">Country<select is="emby-select" name="country" required></select></label>
        <label class="inputContainer">Postal code<input is="emby-input" name="postal" autocomplete="off" required></label>
        <button is="emby-button" class="raised button-submit block" type="submit">Find lineups</button>
      </fieldset>
    </form>
    <form class="lineups" hidden>
      <fieldset disabled>
        <legend>Guide settings</legend>
        <label class="selectContainer">Lineup<select is="emby-select" name="lineup" required></select></label>
        <label class="checkboxContainer"><input type="checkbox" name="all">Use for all tuners</label>
        <div class="tuners"></div>
        <p>Saving adds this lineup to your Schedules Direct account if necessary.</p>
        <button is="emby-button" class="raised button-submit block" type="submit">Save guide</button>
      </fieldset>
    </form>
    <output role="status" aria-live="polite"></output>
  </div>
</div>`,
};

export const controller: PluginConfigurationPage = {
  name: 'schedules-direct-setup.js', resourceOnly: true, contentType: 'application/javascript',
  content: String.raw`define([], function () {
  return function SchedulesDirectSetup(view, params = {}) {
    const client = this.getApiClient();
    const root = view.querySelector('.schedules-direct-setup');
    const account = root.querySelector('.account');
    const search = root.querySelector('.search');
    const listings = root.querySelector('.lineups');
    const result = root.querySelector('output');
    const field = name => root.querySelector('[name="' + name + '"]');
    const tuners = root.querySelector('.tuners');
    const country = field('country'), postal = field('postal'), lineup = field('lineup');
    const providers = 'LiveTv/ListingProviders';
    const get = (path, query) => client.getJSON(client.getUrl(providers + path, query));
    const read = () => client.getNamedConfiguration('livetv');
    const find = (config, id) => config.ListingProviders.find(item => item.Id === id && item.Type.toLowerCase() === 'schedulesdirect');
    let original, hosts, selection, closed = false, busy = false, uncertain = false;

    function clearAccount() { field('user').value = field('password').value = ''; }
    function clearLineups() {
      selection = undefined;
      lineup.replaceChildren();
      listings.hidden = true;
    }
    function lock(disabled) {
      busy = disabled;
      for (const group of root.querySelectorAll('fieldset')) group.disabled = disabled;
    }
    function stale() {
      closed = true;
      throw Error();
    }
    async function check() {
      const current = await read();
      if (closed || JSON.stringify(hosts) !== JSON.stringify(current.TunerHosts)
        || (original.Id && JSON.stringify(original) !== JSON.stringify(find(current, original.Id)))) stale();
    }
    function change(action, failure) {
      if (busy || closed) return;
      lock(true);
      result.textContent = '';
      return Promise.resolve().then(action).catch(() => {
        result.textContent = uncertain ? 'Unable to confirm this change. Check the guide list before trying again.'
          : closed ? 'The guide or tuners changed. Reopen this page.' : failure;
      }).finally(() => {
        clearAccount();
        if (original && !closed && !uncertain) lock(false);
      });
    }
    function submit(form, action, failure) {
      form.addEventListener('submit', event => { event.preventDefault(); change(action, failure); });
    }
    function show(info, config) {
      if (!info) stale();
      original = info;
      hosts = config.TunerHosts;
      const saved = Boolean(info.Id && info.Username && info.Password);
      root.querySelector('.saved-account').hidden = !saved;
      search.hidden = !saved;
      field('all').checked = info.EnableAllTuners !== false;
      tuners.hidden = field('all').checked;
      tuners.replaceChildren();
      for (const host of hosts) {
        const label = document.createElement('label');
        label.className = 'checkboxContainer';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = host.Id;
        input.checked = (info.EnabledTuners || []).includes(host.Id);
        const title = host.FriendlyName && host.FriendlyName !== host.Url && !/[?&=/:\\]/.test(host.FriendlyName)
          ? host.FriendlyName : host.Type + ' ' + host.Id;
        label.append(input, document.createTextNode(' ' + title));
        tuners.append(label);
      }
      return saved;
    }
    async function save(data, query) {
      await check();
      uncertain = true;
      const saved = await client.ajax({ type: 'POST', url: client.getUrl(providers, query),
        data: JSON.stringify(data), contentType: 'application/json', dataType: 'json' }).catch(error => {
          if (error && [400, 401, 403].includes(error.status)) uncertain = false;
          throw error;
        });
      if (!saved || !saved.Id || (original.Id && saved.Id !== original.Id)) throw Error();
      const config = await read();
      const current = find(config, saved.Id);
      if (!current || !current.Username || !current.Password || current.Username !== data.Username
        || current.Password !== data.Password || (query.ValidateListings &&
          (current.ListingsId !== data.ListingsId || current.Country !== data.Country || current.ZipCode !== data.ZipCode
            || current.EnableAllTuners !== data.EnableAllTuners || JSON.stringify(current.EnabledTuners) !== JSON.stringify(data.EnabledTuners)))) throw Error();
      uncertain = false;
      show(current, config);
    }
    async function choices() {
      const location = postal.value.trim();
      clearLineups();
      if (!location || !country.value) return;
      await check();
      const rows = await get('/Lineups', { Id: original.Id, Country: country.value, Location: location });
      await check();
      const options = new Map();
      for (const row of rows) {
        if (typeof row.Id !== 'string' || !row.Id.trim()) throw Error();
        options.set(row.Id, row.Name || row.Id);
      }
      if (!options.size) { result.textContent = 'No lineups found for this postal code.'; return; }
      lineup.append(new Option('Choose a lineup', ''));
      for (const [id, label] of options) lineup.append(new Option(label, id));
      if (options.has(original.ListingsId)) lineup.value = original.ListingsId;
      selection = { location, country: country.value, options };
      listings.hidden = false;
    }
    async function loadCountries() {
      clearLineups();
      search.hidden = true;
      const result = await get('/SchedulesDirect/Countries');
      const options = new Map();
      for (const [region, entries] of Object.entries(result)) {
        if (region === 'ZZZ') continue;
        for (const row of entries) if (row.shortName && row.fullName) options.set(row.shortName, row.fullName);
      }
      if (!options.size) throw Error();
      country.replaceChildren(new Option('Choose a country', ''));
      for (const [code, label] of Array.from(options).sort((a, b) => a[1].localeCompare(b[1]))) country.append(new Option(label, code));
      const code = original.Country || params.country;
      country.value = options.has(code) ? code : '';
      postal.value = original.ZipCode || '';
      search.hidden = false;
      if (country.value && postal.value) await choices();
    }
    country.addEventListener('change', clearLineups);
    postal.addEventListener('input', clearLineups);
    field('all').addEventListener('change', () => { tuners.hidden = field('all').checked; });
    view.addEventListener('viewdestroy', () => { closed = true; clearAccount(); clearLineups(); original = hosts = undefined; });
    submit(account, async () => {
      const user = field('user').value.trim(), password = field('password').value;
      clearAccount();
      if (!user || !password) throw Error();
      await save(Object.assign({}, original, { Type: 'SchedulesDirect', Username: user, Password: password }), { ValidateLogin: true });
      result.textContent = 'Account saved.';
      await loadCountries();
    }, 'Check the account details or reopen the guide to reload the country list.');
    submit(search, choices, 'Unable to load lineups. Check the country and postal code.');
    submit(listings, async () => {
      const all = field('all').checked;
      const selected = all ? [] : Array.from(tuners.querySelectorAll('input:checked'), item => item.value);
      if (!all && !selected.length) { result.textContent = 'Select a tuner.'; return; }
      if (!selection || country.value !== selection.country || postal.value.trim() !== selection.location || !selection.options.has(lineup.value)) {
        clearLineups();
        result.textContent = 'Find lineups again before saving.';
        return;
      }
      await save(Object.assign({}, original, { Country: selection.country, ZipCode: selection.location,
        ListingsId: lineup.value, EnableAllTuners: all, EnabledTuners: selected }), { ValidateListings: true });
      result.textContent = 'Guide saved.';
    }, 'Unable to save the guide.');
    change(async () => {
      const config = await read();
      const info = params.id ? find(config, params.id) : await get('/Default');
      if (show(info, config)) await loadCountries();
    }, 'Unable to load this guide. Reopen the page to try again.');
  };
});`,
};
