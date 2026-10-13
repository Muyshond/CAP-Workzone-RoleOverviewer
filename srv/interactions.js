const cds = require('@sap/cds');
const AdmZip = require('adm-zip');
const fs = require('fs');
const path = require('path');
const { getDestination } = require('@sap-cloud-sdk/connectivity');
const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');

// ─────────────────────────────────────────────────────────────────────────────
//  PROVIDER → DESTINATION MAPPING
//
//  Design Time destinations gebruiken = zelfde als Workzone bij content sync.
//  Uit jouw Channel Manager:
//    S4      → Design Time: "s4dt"   Runtime: "s4"
//    GBX     → Design Time: "GBXdt"  Runtime: "gbx"
//    S4_TMP  → zelfde systeem als S4, dus ook "s4dt"
//
//  be.nmbs.* zijn Content Package channels → geen extern CDM endpoint.
// ─────────────────────────────────────────────────────────────────────────────
const PROVIDER_DESTINATIONS = {
    'S4':     { destination: 's4dt',  cdmPath: '/sap/bc/ui2/cdm3/entities' },
    'GBX':    { destination: 'GBxdt', cdmPath: '' },
    'S4_TMP': { destination: 's4dt',  cdmPath: '/sap/bc/ui2/cdm3/entities' },
};

// Workzone voegt een prefix toe aan externe role IDs.
// Formule: "~" + providerID.toLowerCase() + "_"
//   GBX    → ~gbx_
//   S4     → ~s4_
//   S4_TMP → ~s4_tmp_
function wzPrefix(providerId) {
    return `~${providerId.toLowerCase()}_`;
}

// Eerste getDestination() na een cold start faalt soms transiënt
// ("Failed to load destination.") omdat de connectivity/destination service
// nog niet warm is. Eén retry met korte backoff lost dit op.
async function getDestinationWithRetry(destinationName, attempts = 2, delayMs = 1000) {
    for (let i = 1; i <= attempts; i++) {
        try {
            return await getDestination({ destinationName });
        } catch (err) {
            if (i === attempts) throw err;
            console.warn(`  ⚠ getDestination("${destinationName}") mislukt (poging ${i}/${attempts}): ${err.message} — retry...`);
            await new Promise(res => setTimeout(res, delayMs));
        }
    }
}

// Haal het 32-karakter hex businessapp ID uit een viz ID, ongeacht het prefix-formaat
// (bv. "gbx_HEXID" of "ds4_110_HEXID" geven beide het juiste HEXID terug).
function extractHexAppId(appId) {
    const match = appId.match(/[0-9A-Fa-f]{32}/);
    return match ? match[0] : null;
}


module.exports = cds.service.impl(async function () {

    // ── Lokale zip (offline / localhost) ─────────────────────────────────────
    this.on('analyzeExport', async (req) => {
        try {
            const zipPath = path.join(__dirname, '..', 'data', 'ContentTransport.zip');
            if (!fs.existsSync(zipPath)) { req.error(404, `Zip niet gevonden: ${zipPath}`); return; }
            return new WorkzoneAnalyzer().analyzeFromBuffer(fs.readFileSync(zipPath), {});
        } catch (err) {
            console.error('analyzeExport fout:', err);
            req.error(500, `Analyse mislukt: ${err.message}`);
        }
    });

    // ── Live Workzone data via destination + siteId ───────────────────────────
    this.on('getWorkzoneData', async (req) => {
        const { env, siteId } = req.data;
        if (!env || !siteId) { req.error(400, 'env en siteId zijn verplicht.'); return; }

        try {
            console.log(`\n=== Workzone ophalen: env="${env}", siteId="${siteId}" ===`);
            const workzoneDest = await getDestinationWithRetry(`workzone-api-${env}`);

            console.log('Zip export + S4HANA CDM (rollen, app-titels, catalogs) parallel ophalen...');
            const [zipResp, { roleMap: providerRoleMap, appTitleMap, catalogs: providerCatalogs }] = await Promise.all([
                executeHttpRequest(workzoneDest, {
                    method: 'GET',
                    url: `/cdm_export_service/v1/export/site(siteID='${siteId}')`,
                    responseType: 'arraybuffer'
                }),
                fetchAllProviderRoles()
            ]);
            const zipBuffer = Buffer.from(zipResp.data);
            console.log(`zip export: ${(zipBuffer.length / 1024).toFixed(0)} KB`);

            return new WorkzoneAnalyzer().analyzeFromBuffer(zipBuffer, providerRoleMap, appTitleMap, providerCatalogs);

        } catch (err) {
            console.error('getWorkzoneData fout:', err.message);
            req.error(500, `Workzone data laden mislukt: ${err.message}`);
        }
    });
});


// ─────────────────────────────────────────────────────────────────────────────
//  Haal voor elke geconfigureerde provider alle rollen op.
//  Providers met dezelfde destination worden gegroepeerd (bv. S4 + S4_TMP →
//  één HTTP-call naar s4dt).
//
//  Noot: S4 CDM geeft app-titels terug via texts[].textDictionary.title.
//  identification.title is altijd "{{title}}" — de echte naam zit in texts[].
// ─────────────────────────────────────────────────────────────────────────────
async function fetchAllProviderRoles() {
    const roleMap = {};
    const globalAppTitleMap = {};
    const catalogs = [];

    // Groepeer providers per destination om dubbele calls te vermijden
    const destGroups = {};
    for (const [providerId, cfg] of Object.entries(PROVIDER_DESTINATIONS)) {
        (destGroups[cfg.destination] ??= { cfg, providers: [] }).providers.push(providerId);
    }

    await Promise.allSettled(
        Object.entries(destGroups).map(async ([destName, { cfg, providers }]) => {
            try {
                console.log(`  → Destination "${destName}"  (providers: ${providers.join(', ')})`);
                const dest = await getDestinationWithRetry(destName);

                const [rolesResp, appsResp, catalogsResp] = await Promise.all([
                    executeHttpRequest(dest, {
                        method: 'GET',
                        url: cfg.cdmPath,
                        params: { entityType: 'role' },
                        headers: { 'Accept': 'application/json' }
                    }),
                    executeHttpRequest(dest, {
                        method: 'GET',
                        url: cfg.cdmPath,
                        params: { entityType: 'businessapp' },
                        headers: { 'Accept': 'application/json' }
                    }).catch(() => null),
                    executeHttpRequest(dest, {
                        method: 'GET',
                        url: cfg.cdmPath,
                        params: { entityType: 'catalog' },
                        headers: { 'Accept': 'application/json' }
                    }).catch(err => {
                        console.warn(`    ⚠ catalogs voor ${destName} niet opgehaald: ${err.message}`);
                        return null;
                    })
                ]);

                // App-titel map opbouwen uit texts[] — identification.title is altijd {{title}}
                // maar texts[].textDictionary.title bevat de echte vertaalde naam.
                const localAppTitleMap = {};
                if (appsResp) {
                    const appEntities = normalizeCdmEntities(appsResp.data);
                    for (const e of appEntities) {
                        const id = e?.identification?.id;
                        if (!id) continue;
                        const title = resolveTextsTitle(e?.texts);
                        if (title) localAppTitleMap[id] = title;
                    }
                    Object.assign(globalAppTitleMap, localAppTitleMap);
                    console.log(`    ✓ ${Object.keys(localAppTitleMap).length} app-titels opgehaald`);
                }

                for (const providerId of providers) {
                    const roles = parseCdmRoles(rolesResp.data, providerId, localAppTitleMap);
                    roles.forEach(r => { roleMap[r.wzId] = r; });
                    console.log(`    ✓ ${roles.length} rollen voor ${providerId}  (prefix: "${wzPrefix(providerId)}")`);
                }

                if (catalogsResp) {
                    const parsed = parseCdmCatalogs(catalogsResp.data, providers[0], localAppTitleMap);
                    catalogs.push(...parsed);
                    console.log(`    ✓ ${parsed.length} catalogs voor ${providers.join('/')}`);
                    if (parsed.length === 0) {
                        // Vorm van de response loggen zodat we de parser kunnen aanpassen
                        const sample = normalizeCdmEntities(catalogsResp.data)[0] ?? catalogsResp.data;
                        console.log(`    ℹ catalog response (eerste entiteit, ingekort): ${JSON.stringify(sample)?.slice(0, 1000)}`);
                    }
                }

            } catch (err) {
                console.warn(`    ✗ ${destName} mislukt: ${err.message}`);
            }
        })
    );

    console.log(`  Totaal in roleMap: ${Object.keys(roleMap).length}, catalogs: ${catalogs.length}`);
    return { roleMap, appTitleMap: globalAppTitleMap, catalogs };
}

// Normaliseer CDM response naar array van entiteiten
function normalizeCdmEntities(data) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.d?.results))
        return data.d.results.map(r => typeof r.cdm_json === 'string' ? JSON.parse(r.cdm_json) : r);
    if (Array.isArray(data?.value)) return data.value;
    return [];
}

// Lees de echte titel uit texts[] — prefereer 'en', dan '' (default), dan eerste entry
function resolveTextsTitle(texts) {
    if (!Array.isArray(texts) || texts.length === 0) return null;
    const preferred = texts.find(t => t.locale === 'en')
                   || texts.find(t => t.locale === '')
                   || texts[0];
    const title = preferred?.textDictionary?.title;
    return (title && !title.startsWith('{{')) ? title : null;
}


function resolveCdmPlaceholderTitle(cdm) {
    const texts = cdm?.texts;
    if (!texts || Array.isArray(texts)) return null;
    const placeholder = cdm?.identification?.title || '';
    const key = placeholder.match(/^\{\{(.+)\}\}$/)?.[1];
    const keys = [key, 'appTitle', 'cdm|identification|title'].filter(Boolean);
    for (const k of keys) {
        const value = texts[k]?.value;
        const title = value?.[''] || value?.en;
        if (title && !title.startsWith('{{')) return title;
    }
    return null;
}


// ─────────────────────────────────────────────────────────────────────────────
//  Parseert S4HANA CDM response en berekent het Workzone-compatible ID.
//
//  S4HANA geeft:  { identification: { id: "S4D_BCGN_MDGA_REQXX" } }
//  Workzone wil:  "~gbx_S4D_BCGN_MDGA_REQXX"  (= wzPrefix(provider) + s4Id)
//
//  Ondersteunde response formaten:
//    • CDM v3 array  →  [ { identification, payload, texts }, ... ]
//    • OData v2      →  { d: { results: [ { cdm_json: "..." }, ... ] } }
//    • OData v4      →  { value: [...] }
// ─────────────────────────────────────────────────────────────────────────────
function parseCdmRoles(data, providerId, appTitleMap = {}) {
    const prefix = wzPrefix(providerId);

    const entities = normalizeCdmEntities(data);

    return entities
        .filter(e => {
            const type = e?.identification?.entityType || e?.cdm?.identification?.entityType;
            return type === 'role';
        })
        .map(e => {
            const ident   = e?.identification || e?.cdm?.identification || {};
            const payload = e?.payload        || e?.cdm?.payload        || {};

            const s4RoleId  = ident.id || '';
            const roleTitle = resolveTextsTitle(e?.texts || e?.cdm?.texts) || s4RoleId;

            // Apps in payload.apps of payload.viz — filter generic systeem-apps eruit
            // App-titels worden opgezocht in appTitleMap (gebouwd uit businessapp texts[])
            const GENERIC_APP_PREFIXES = ['businessapp.flp.', 'businessapp.gui.', 'businessapp.wda.'];
            const rawApps = payload.apps || payload.viz || [];
            const apps = rawApps
                .map(a => {
                    const id = a?.id || a?.vizId || String(a);
                    const title = appTitleMap[id] || (a?.title?.startsWith('{{') ? null : a?.title) || null;
                    return { id, title };
                })
                .filter(a => a.id && !GENERIC_APP_PREFIXES.some(p => a.id.startsWith(p)));

            return {
                s4Id:       s4RoleId,               // origineel S4HANA ID
                wzId:       prefix + s4RoleId,      // Workzone ID (met prefix)
                providerId,
                title:      roleTitle,
                apps
            };
        })
        .filter(r => r.s4Id);
}


// Catalogs uit de S4/GBX CDM API → zelfde boomstructuur als de BTP catalogs (catalog → apps).
// Apps kunnen in payload.viz / payload.apps (CDM v3) of relations.viz (Workzone formaat) staan.
function parseCdmCatalogs(data, providerId, appTitleMap = {}) {
    const prefix = wzPrefix(providerId);

    return normalizeCdmEntities(data)
        .filter(e => {
            const type = e?.identification?.entityType || e?.cdm?.identification?.entityType;
            return !type || type === 'catalog';
        })
        .map(e => {
            const ident   = e?.identification || e?.cdm?.identification || {};
            const payload = e?.payload        || e?.cdm?.payload        || {};
            const id = ident.id;
            if (!id) return null;

            const rawApps = [
                ...(payload.viz || []),
                ...(payload.apps || []),
                ...(e?.relations?.viz || e?.cdm?.relations?.viz || []).map(r => r?.target)
            ];
            const seen = new Set();
            const children = rawApps
                .map(a => typeof a === 'string' ? a : (a?.appId || a?.id || a?.vizId))
                .filter(appId => appId && !seen.has(appId) && seen.add(appId))
                .map(appId => ({
                    id: appId, type: 'app',
                    title: appTitleMap[appId] || appId,
                    fullId: appId,
                    providerId
                }));

            const texts = e?.texts || e?.cdm?.texts;
            return {
                id: prefix + id, type: 'catalog',
                title: resolveTextsTitle(texts) || resolveCdmPlaceholderTitle({ texts, identification: ident }) || id,
                description: '',
                fullId: prefix + id,
                providerId,
                appCount: children.length,
                children
            };
        })
        .filter(Boolean);
}


// ─────────────────────────────────────────────────────────────────────────────
class WorkzoneAnalyzer {

    constructor() {
        this.data = {
            spaces: [], workpages: [], relations_sp_wp: [],
            business_apps: [], roles: [], catalogs: [], metadata: {},
            direct_role_relations: {}, catalog_relations: {}
        };
    }

    analyzeFromBuffer(zipBuffer, providerRoleMap, appTitleMap = {}, providerCatalogs = []) {
        this.loadDataFromFiles(this.extractZip(zipBuffer));
        return this.generateUI5Hierarchy(providerRoleMap, appTitleMap, providerCatalogs);
    }

    extractZip(zipBuffer) {
        const zip = new AdmZip(zipBuffer);
        const files = {};

        zip.getEntries().forEach(entry => {
            if (!entry.isDirectory && entry.entryName.endsWith('.json')) {
                try { files[entry.entryName] = JSON.parse(entry.getData().toString('utf8')); }
                catch { /* skip */ }
            }
        });

        // Geneste content.zip (CEP runtime agent)
        zip.getEntries().forEach(entry => {
            if (!entry.isDirectory && entry.entryName.endsWith('.zip')) {
                try {
                    new AdmZip(entry.getData()).getEntries().forEach(nested => {
                        if (!nested.isDirectory && nested.entryName.endsWith('.json')) {
                            try {
                                files[`${entry.entryName}/${nested.entryName}`] =
                                    JSON.parse(nested.getData().toString('utf8'));
                            } catch { /* skip */ }
                        }
                    });
                } catch { /* skip */ }
            }
        });

        return files;
    }

    loadDataFromFiles(files) {
        for (const [name, content] of Object.entries(files)) {
            if (name.includes('export_data') || name.includes('export_metadata')) {
                this.data.metadata = content;
            } else if (name.includes('1_DataFile_SP.json')) {
                this.data.spaces = content;
            } else if (name.includes('1_DataFile_WPV.json')) {
                this.data.workpages = content;
            } else if (name.includes('1_DataFile_SP-WP.json')) {
                this.data.relations_sp_wp = content;
            } else if (name.toLowerCase().includes('catalog') && name.endsWith('.json')) {
                if (name.toLowerCase().includes('relations')) {
                    if (content?.id) this.data.catalog_relations[content.id] = content.relations || {};
                } else if (Array.isArray(content)) {
                    this.data.catalogs.push(...content);
                }
            } else if (name.toLowerCase().includes('businessapp') && name.endsWith('.json')) {
                if (Array.isArray(content)) this.data.business_apps.push(...content);
            } else if (name.toLowerCase().includes('role') && name.endsWith('.json')) {
                if (name.toLowerCase().includes('relations')) {
                    if (content?.id) this.data.direct_role_relations[content.id] = content.relations || {};
                } else if (Array.isArray(content)) {
                    this.data.roles.push(...content);
                }
            }
        }
    }

    generateUI5Hierarchy(providerRoleMap, appTitleMap = {}, providerCatalogs = []) {

        // Lokale BTP app titels uit ZIP data
        const localAppTitleMap = {};
        this.data.business_apps.forEach(app => {
            const id = app.cdm?.identification?.id || app.identification?.id;
            if (!id) return;
            const title = resolveTextsTitle(app.cdm?.texts) ||
                          resolveTextsTitle(app.texts) ||
                          resolveCdmPlaceholderTitle(app.cdm) ||
                          app.cdm?.identification?.title;
            if (title && !title.startsWith('{{')) localAppTitleMap[id] = title;
        });

        // Gecombineerde lookup: CDM API titels + lokale ZIP titels
        const allAppTitles = { ...localAppTitleMap, ...appTitleMap };

        // App lookup per ID voor de bron (provider) van een app
        const businessAppById = {};
        this.data.business_apps.forEach(app => {
            const id = app.cdm?.identification?.id;
            if (id) businessAppById[id] = app;
        });

        // Workpage lookup per ID — prefereer 'en', val terug op 'master' als er
        // geen en-vertaling bestaat (anders verdwijnen niet-vertaalde pages stilletjes).
        const workpageById = {};
        this.data.workpages.forEach(wp => {
            if (wp.language !== 'en' && wp.language !== 'master') return;
            const existing = workpageById[wp.id];
            if (!existing || (existing.language === 'master' && wp.language === 'en')) {
                workpageById[wp.id] = wp;
            }
        });

        // Workpage → viz IDs
        const wpVizMap = {};
        Object.values(workpageById).forEach(wp => {
            wpVizMap[wp.id] = wp.workPageVizsId || [];
        });

        // Space → workpages
        const spWpMap = {};
        this.data.relations_sp_wp.forEach(rel => {
            (spWpMap[rel.spaceId] ??= []).push(rel.workPageId);
        });

        // Space detail cache
        const spaceDetails = {};
        this.data.spaces.forEach(sp => {
            if (!['master', 'en'].includes(sp.language)) return;

            const spaceNode = {
                id: sp.id, type: 'space',
                title: sp.mergedEntity?.value?.title || sp.descriptor?.value?.title || sp.id,
                pageCount: 0, appCount: 0, children: []
            };

            (spWpMap[sp.id] || []).forEach(wpId => {
                const wp = workpageById[wpId];
                if (!wp) return;

                const vizIds = (wpVizMap[wpId] || []).map(v => v.split('#')[0]);
                const pageNode = {
                    id: wpId, type: 'page',
                    title: wp.mergedEntity?.descriptor?.value?.title || wpId,
                    appCount: vizIds.length, children: []
                };

                vizIds.forEach(appId => {
                    const bareId = extractHexAppId(appId);
                    const title = allAppTitles[appId] || (bareId && allAppTitles[bareId]) || this._friendlyName(appId);
                    pageNode.children.push({ id: appId, type: 'app', title, fullId: appId, providerId: this._appSource(appId, businessAppById) });
                });

                spaceNode.children.push(pageNode);
                spaceNode.pageCount++;
                spaceNode.appCount += vizIds.length;
            });

            spaceDetails[sp.id] = spaceNode;
        });

        // ── Rollen samenstellen ───────────────────────────────────────────────
        const rolesHierarchy = [];
        let enriched = 0, notEnriched = 0;

        this.data.roles.forEach(role => {
            const roleId     = role.cdm?.identification?.id;
            const providerId = role.cdm?.identification?.providerId;
            if (!roleId) return;

            const isBackend = !!(role.cdm?.relations?.base?.length);
            const children  = [];
            let totalApps   = 0;

            if (!isBackend) {
                // ── Lokale rollen: data uit de zip ────────────────────────────
                const rels = this.data.direct_role_relations[roleId] || {};

                (rels.space || []).forEach(spId => {
                    const sp = spaceDetails[spId];
                    if (sp) { children.push(JSON.parse(JSON.stringify(sp))); totalApps += sp.appCount; }
                });

                const appIds = new Set([
                    ...(rels.businessapp || []),
                    ...this.data.business_apps
                        .filter(a => (a.cdm?.relations?.roles || []).some(r => r.target?.id === roleId))
                        .map(a => a.cdm?.identification?.id)
                        .filter(Boolean)
                ]);
                appIds.forEach(appId => {
                    const bareId = extractHexAppId(appId);
                    const title = allAppTitles[appId] || (bareId && allAppTitles[bareId]) || this._friendlyName(appId);
                    children.push({ id: appId, type: 'app', title, fullId: appId, providerId: this._appSource(appId, businessAppById) });
                    totalApps++;
                });

            } else {
                // ── Backend rollen: data uit S4HANA CDM ───────────────────────
                // roleId = "~gbx_S4D_BCGN_MDGA_REQXX"
                // providerRoleMap heeft sleutel "~gbx_S4D_BCGN_MDGA_REQXX" (wzId)
                const pData = providerRoleMap[roleId];

                if (pData?.apps?.length) {
                    enriched++;
                    pData.apps.forEach(app => {
                        children.push({
                            id: app.id, type: 'app',
                            title: app.title || app.id,
                            fullId: app.id,
                            providerId: providerId
                        });
                        totalApps++;
                    });
                } else {
                    notEnriched++;
                    // Content Package channel (be.nmbs.*) of destination niet bereikbaar
                }
            }

            const roleTitle =
                role.cdm?.texts?.['cdm|identification|title']?.value?.[''] ||
                providerRoleMap[roleId]?.title ||
                this._friendlyName(roleId);

            rolesHierarchy.push({
                id: roleId, type: 'role',
                title: roleTitle, fullId: roleId,
                providerId: providerId || 'BTP',
                isBackendRole: isBackend,
                hasProviderData: isBackend ? !!(providerRoleMap[roleId]?.apps?.length) : true,
                spaceCount: children.filter(c => c.type === 'space').length,
                totalPages:  children.filter(c => c.type === 'space')
                                     .reduce((s, sp) => s + (sp.pageCount || 0), 0),
                totalApps,
                children
            });
        });

        const catalogsHierarchy = this.data.catalogs.map(cat => {
            const catId = cat.cdm?.identification?.id;
            if (!catId) return null;

            const appIds = new Set([
                ...(this.data.catalog_relations[catId]?.businessapp || []),
                ...(cat.cdm?.relations?.viz || []).map(v => v.target?.id).filter(Boolean)
            ]);
            const children = [...appIds].map(appId => {
                const bareId = extractHexAppId(appId);
                const title = allAppTitles[appId] || (bareId && allAppTitles[bareId]) || this._friendlyName(appId);
                return { id: appId, type: 'app', title, fullId: appId, providerId: this._appSource(appId, businessAppById) };
            });

            return {
                id: catId, type: 'catalog',
                title: cat.cdm?.texts?.['cdm|identification|title']?.value?.[''] || catId,
                description: cat.cdm?.texts?.['cdm|identification|description']?.value?.[''] || '',
                fullId: catId,
                providerId: 'Local',
                appCount: children.length,
                children
            };
        }).filter(Boolean);

        // Catalogs uit S4/GBX (CDM API) onder de BTP catalogs
        catalogsHierarchy.push(...providerCatalogs);

        if (enriched + notEnriched > 0) {
            console.log(`Backend rollen: ${enriched} met apps van S4HANA, ${notEnriched} zonder (Content Package of onbereikbaar)`);
        }

        return {
            roles: rolesHierarchy,
            catalogs: catalogsHierarchy,
            statistics: {
                totalRoles:      rolesHierarchy.length,
                totalCatalogs:   catalogsHierarchy.length,
                totalSpaces:     Object.keys(spaceDetails).length,
                totalPages:      Object.keys(workpageById).length,
                totalApps:       rolesHierarchy.reduce((s, r) => s + (r.totalApps || 0), 0),
                backendEnriched: enriched,
                backendEmpty:    notEnriched
            }
        };
    }

    
    _appSource(appId, businessAppById) {
        if (!appId) return '';
        const bareId = appId.split('#')[0];
        const app = businessAppById[bareId];

        if (app) {
            const providerId = app.cdm?.identification?.providerId;
            if (providerId === 'saas_approuter') return 'HTML5';
            if (providerId) return providerId;
            const destination = app.cdm?.payload?.targetAppConfig?.['sap.app']?.destination;
            return destination ? `Local → ${destination}` : 'Local';
        }

        const hexMatch = bareId.match(/^(.+?)_[0-9A-Fa-f]{32}$/);
        if (hexMatch) return hexMatch[1].toUpperCase();
        if (bareId.startsWith('saas_approuter_')) return 'HTML5';
        const packageId = bareId.split('_')[0];
        if (bareId.includes('_') && packageId.includes('.')) return packageId;
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bareId)) return 'Local (niet in export)';
        return '';
    }

    _friendlyName(id) {
        if (!id) return '';
        if (id.includes('#')) return id.split('#').pop();
        if (id.startsWith('~')) {
            // "~gbx_S4D_FIOA_VIMC_XXXXX" → "S4D_FIOA_VIMC_XXXXX"
            const parts = id.slice(1).split('_');
            return parts.slice(1).join('_');
        }
        if (id.includes('_')) return id.split('_').pop();
        return id;
    }
}