import MessageBox from "sap/m/MessageBox";
import Controller from "sap/ui/core/mvc/Controller";
import JSONModel from "sap/ui/model/json/JSONModel";
import ODataModel from "sap/ui/model/odata/v4/ODataModel";
import ResourceModel from "sap/ui/model/resource/ResourceModel";
import TreeTable from "sap/ui/table/TreeTable";
import Select from "sap/m/Select";
import Button from "sap/m/Button";

/**
 * @namespace be.nmbs.overviewworkzone.controller
 */
export default class overview extends Controller {

    private _sCurrentQuery: string = "";
    private _aOriginalRoles: any[] = [];
    private _aOriginalCatalogs: any[] = [];
    private _bLoading: boolean = false;
    private _sTabKey: string = "all";

    public onInit(): void {
        // Leeg model zodat tellers 0 tonen i.p.v. "undefined" voor de eerste load
        this.getView()?.setModel(new JSONModel(this._emptyData()));
        this.getView()?.setModel(new JSONModel({ env: "dev", tab: "all", busy: false }), "ui");

        this.getView()?.addEventDelegate({
            onBeforeShow: () => {
                // Even wachten na het tonen van de view zodat de OData-model/destination
                // setup zeker klaar is voor de automatische eerste load.
                const button = this.byId("loadbutton") as Button;
                setTimeout(() => button.setEnabled(true), 2000);
            }
        });
    }


    private async _loadData(): Promise<void> {
        const oView = this.getView();
        if (!oView) return;

        // Laden duurt ~30s; een tweede call (dubbele onBeforeShow of klik) zou alles opnieuw doen
        if (this._bLoading) return;

        const oModel = this.getOwnerComponent()?.getModel() as ODataModel;
        if (!oModel) { console.error("OData v4 model niet gevonden."); return; }

        const isLocal = ["localhost", "port", "4004"].some(s => window.location.hostname.includes(s));
        const oTable = this.byId("roleTree") as TreeTable;

        const oLoadButton = this.byId("loadbutton") as Button;

        this._bLoading = true;
        (this.getView()?.getModel("ui") as JSONModel)?.setProperty("/busy", true);
        oTable?.setBusy(true);
        oLoadButton?.setEnabled(false);
        try {
            let oBinding;

            if (isLocal) {
                oBinding = oModel.bindContext("/analyzeExport(...)");
            } else {
                const sEnv    = (this.byId("environmentSelect") as Select)?.getSelectedKey() || "dev";
                //const sSiteId = ((this.byId("siteIdInput") as Input)?.getValue() || "").trim();
                const sSiteId = "1af031d9-9029-49a0-9ab5-f880ce5118bb";
                if (!sSiteId) {
                    MessageBox.warning(this._text("msgSiteIdRequired"));
                    return;
                }

                oBinding = oModel.bindContext("/getWorkzoneData(...)", undefined, {
                    $$inheritExpandSelect: false
                });
                oBinding.setParameter("env",    sEnv);
                oBinding.setParameter("siteId", sSiteId);
            }

            await oBinding.execute();

            const result = oBinding.getBoundContext()?.getObject() as any;
            const raw    = result?.value || result;
            const data   = Array.isArray(raw) ? raw[0] : raw;

            data._searchQuery = "";
            this._aOriginalRoles = JSON.parse(JSON.stringify(data.roles || []));
            this._aOriginalCatalogs = JSON.parse(JSON.stringify(data.catalogs || []));
            // Boom volgens de geselecteerde tab (bij "all": catalogs onderaan, onder de rollen)
            data.roles = this._treeNodes();

            this.getView()?.setModel(new JSONModel(data));
            this._applyFilter();

            oBinding.destroy();

        } catch (error: any) {
            console.error("Fout tijdens laden:", error);
            if (!error.canceled) {
                MessageBox.error(this._text("msgLoadFailed", [error.message || "Server Error"]));
            }
        } finally {
            this._bLoading = false;
            (this.getView()?.getModel("ui") as JSONModel)?.setProperty("/busy", false);
            oTable?.setBusy(false);
            oLoadButton?.setEnabled(true);
        }
    }

    public onLoad(): void {
        this._loadData();
    }


    public onSearch(oEvent: any): void {
        const sQuery = (oEvent.getParameter("query") || oEvent.getParameter("newValue") || "").trim();
        this._sCurrentQuery = sQuery.toLowerCase();
        this._applyFilter();
    }

    public onTabSelect(oEvent: any): void {
        this._sTabKey = oEvent.getParameter("key") || "all";
        this._applyFilter();
    }

    // Reset filters: omgeving, zoekterm en tab
    public onClear(): void {
        (this.getView()?.getModel("ui") as JSONModel)?.setData({ env: "dev", tab: "all", busy: this._bLoading });
        (this.byId("searchField") as any)?.setValue("");
        this._sCurrentQuery = "";
        this._sTabKey = "all";
        this._applyFilter();
    }

    public formatEnvironment(sLabel: string, sEnv: string): string {
        return `${sLabel}: ${(sEnv || "").toUpperCase()}`;
    }

    private _emptyData(): any {
        return {
            roles: [],
            catalogs: [],
            _searchQuery: "",
            statistics: { totalRoles: 0, totalSpaces: 0, totalPages: 0, totalApps: 0, totalCatalogs: 0 }
        };
    }

    // Past tab + zoekterm toe op de boom
    private _applyFilter(): void {
        const oTable = this.byId("roleTree") as TreeTable;
        const oModel = this.getView()?.getModel() as JSONModel;
        if (!oTable || !oModel) return;

        if (this._sCurrentQuery.length > 0) {
            const aFiltered = this._filterTree(this._treeNodes(), this._sCurrentQuery, false);
            oModel.setProperty("/roles", aFiltered);
            oModel.setProperty("/_searchQuery", this._sCurrentQuery);
            oModel.refresh(true);
            oTable.expandToLevel(10);
        } else {
            oModel.setProperty("/roles", this._treeNodes());
            oModel.setProperty("/_searchQuery", "");
            oModel.refresh(true);
            oTable.collapseAll();
        }
    }

    // Kopie van de nodes voor de boom, afhankelijk van de geselecteerde tab
    private _treeNodes(): any[] {
        const aRoles    = JSON.parse(JSON.stringify(this._aOriginalRoles));
        const aCatalogs = JSON.parse(JSON.stringify(this._aOriginalCatalogs));
        switch (this._sTabKey) {
            case "role":    return aRoles;
            case "catalog": return aCatalogs;
            case "space":
            case "page":    return this._collectByType(aRoles, this._sTabKey);
            case "app":     return this._collectByType([...aRoles, ...aCatalogs], "app");
            default:        return [...aRoles, ...aCatalogs]; // catalogs onderaan
        }
    }

    // Unieke nodes (op id) van een bepaald type, met hun kinderen
    private _collectByType(aNodes: any[], sType: string, oSeen: Map<string, any> = new Map()): any[] {
        for (const node of aNodes) {
            if (node.type === sType) {
                const sKey = node.id || node.title;
                if (!oSeen.has(sKey)) oSeen.set(sKey, node);
            } else if (node.children?.length > 0) {
                this._collectByType(node.children, sType, oSeen);
            }
        }
        return Array.from(oSeen.values());
    }


    public async onExportToExcel(): Promise<void> {
        const oModel = this.getView()?.getModel() as JSONModel;
        if (!oModel) return;

        try {
            const XLSX    = await this._loadSheetJS();
            const oStats  = oModel.getProperty("/statistics") || {};
            const sEnv    = (this.byId("environmentSelect") as Select)?.getSelectedItem()?.getText() || "LOCAL";

            const rows: any[][] = [];

            rows.push([
                this._text("excelColRoleName"), this._text("excelColRoleId"), this._text("excelColProvider"),
                this._text("excelColSpaceName"), this._text("excelColSpaceId"),
                this._text("excelColPageName"), this._text("excelColPageId"),
                this._text("excelColAppName"), this._text("excelColAppId")
            ]);
            rows.push([
                this._text("excelStatRoles",  [oStats.totalRoles  ?? ""]),
                this._text("excelStatSpaces", [oStats.totalSpaces ?? ""]),
                this._text("excelStatPages",  [oStats.totalPages  ?? ""]),
                this._text("excelStatApps",   [oStats.totalApps   ?? ""]),
                this._text("excelStatCatalogs", [oStats.totalCatalogs ?? ""]),
                "", "", "", ""
            ]);
            rows.push(["", "", "", "", "", "", "", "", ""]);

            for (const role of this._aOriginalRoles) {
                const spaces = role.children || [];

                if (spaces.length === 0) {
                    rows.push([role.title || "", role.id || "", role.providerId || "BTP", "", "", "", "", "", ""]);
                    continue;
                }

                let roleFirstRow = true;
                for (const space of spaces) {
                    const pages = space.children || [];
                    if (pages.length === 0) {
                        const row = this._makeRow();
                        if (roleFirstRow) { row[0] = role.title || ""; row[1] = role.id || ""; row[2] = role.providerId || "BTP"; roleFirstRow = false; }
                        row[3] = space.title || ""; row[4] = space.id || "";
                        rows.push(row); continue;
                    }

                    let spaceFirstRow = true;
                    for (const page of pages) {
                        const apps = page.children || [];
                        if (apps.length === 0) {
                            const row = this._makeRow();
                            if (roleFirstRow)  { row[0] = role.title  || ""; row[1] = role.id  || ""; row[2] = role.providerId || "BTP"; roleFirstRow  = false; }
                            if (spaceFirstRow) { row[3] = space.title || ""; row[4] = space.id || ""; spaceFirstRow = false; }
                            row[5] = page.title || ""; row[6] = page.id || "";
                            rows.push(row); continue;
                        }

                        let pageFirstRow = true;
                        for (const app of apps) {
                            const row = this._makeRow();
                            if (roleFirstRow)  { row[0] = role.title  || ""; row[1] = role.id  || ""; row[2] = role.providerId || "BTP"; roleFirstRow  = false; }
                            if (spaceFirstRow) { row[3] = space.title || ""; row[4] = space.id || ""; spaceFirstRow = false; }
                            if (pageFirstRow)  { row[5] = page.title  || ""; row[6] = page.id  || ""; pageFirstRow  = false; }
                            row[7] = app.title || app.id || "";
                            row[8] = app.id || "";
                            rows.push(row);
                        }
                    }
                }
            }

            const ws = XLSX.utils.aoa_to_sheet(rows);
            ws["!cols"] = [{ wch: 35 }, { wch: 55 }, { wch: 25 }, { wch: 35 }, { wch: 40 }, { wch: 35 }, { wch: 40 }, { wch: 35 }, { wch: 55 }];
            ws["!freeze"] = { xSplit: 0, ySplit: 1 };

            for (let col = 0; col <= 8; col++) {
                const addr = XLSX.utils.encode_cell({ r: 0, c: col });
                if (!ws[addr]) continue;
                ws[addr].s = { font: { bold: true, color: { rgb: "0070F2" }, sz: 10 }, fill: { patternType: "solid", fgColor: { rgb: "E8F2FF" } }, alignment: { horizontal: "left" } };
            }

            const colColors: Record<number, string> = { 0: "F5F5F5", 1: "F5F5F5", 2: "F5F5F5", 3: "E8F2FF", 4: "E8F2FF", 5: "FFF8E6", 6: "FFF8E6", 7: "EDFBF0", 8: "EDFBF0" };
            const range = XLSX.utils.decode_range(ws["!ref"] || "A1");
            for (let r = 3; r <= range.e.r; r++) {
                for (let c = 0; c <= 8; c++) {
                    const addr = XLSX.utils.encode_cell({ r, c });
                    if (!ws[addr] || !ws[addr].v) continue;
                    ws[addr].s = { fill: { patternType: "solid", fgColor: { rgb: colColors[c] } }, alignment: { vertical: "center" }, font: { sz: 10 } };
                }
            }

            const wb = XLSX.utils.book_new();
            XLSX.utils.book_append_sheet(wb, ws, "Workzone Hierarchy");
            XLSX.utils.book_append_sheet(wb, this._buildCatalogSheet(XLSX), "Catalogs");

            const sDate = new Date().toISOString().slice(0, 10);
            XLSX.writeFile(wb, `WorkzoneHierarchy_${sEnv}_${sDate}.xlsx`);

        } catch (error: any) {
            console.error("Export mislukt:", error);
            MessageBox.error(this._text("msgExportFailed", [error.message || "Onbekende fout"]));
        }
    }

    
    private _buildCatalogSheet(XLSX: any): any {
        const rows: any[][] = [[
            this._text("excelColCatalogName"), this._text("excelColCatalogId"), this._text("excelColCatalogDescription"),
            this._text("excelColAppName"), this._text("excelColAppId")
        ]];

        for (const catalog of this._aOriginalCatalogs) {
            const apps = catalog.children || [];
            const catalogCells = [catalog.title || "", catalog.id || "", catalog.description || ""];
            if (apps.length === 0) { rows.push([...catalogCells, "", ""]); continue; }

            apps.forEach((app: any, i: number) => {
                rows.push([...(i === 0 ? catalogCells : ["", "", ""]), app.title || app.id || "", app.id || ""]);
            });
        }

        const ws = XLSX.utils.aoa_to_sheet(rows);
        ws["!cols"] = [{ wch: 35 }, { wch: 40 }, { wch: 40 }, { wch: 35 }, { wch: 55 }];
        ws["!freeze"] = { xSplit: 0, ySplit: 1 };
        return ws;
    }

    private _makeRow(): any[] { return ["", "", "", "", "", "", "", "", ""]; }

    // UI5s export to excel tool niet goed voor onze use case. npm package doet moeilijk
    // Dus haal XLSX package statisch op.
    private _loadSheetJS(): Promise<any> {
        return new Promise((resolve, reject) => {
            if ((window as any).XLSX) { resolve((window as any).XLSX); return; }
            const script = document.createElement("script");
            script.src = "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js";
            script.onload  = () => resolve((window as any).XLSX);
            script.onerror = () => reject(new Error(this._text("msgSheetJsLoadFailed")));
            document.head.appendChild(script);
        });
    }


    private _filterTree(aNodes: any[], sQuery: string, bAncestorMatched: boolean): any[] {
        const aResult: any[] = [];
        for (const node of aNodes) {
            if (bAncestorMatched) {
                const oKept = { ...node };
                oKept.highlighted = this._nodeMatches(node, sQuery);
                if (node.children?.length > 0) oKept.children = this._filterTree(node.children, sQuery, true);
                aResult.push(oKept);
                continue;
            }
            const bDirectMatch = this._nodeMatches(node, sQuery);
            if (bDirectMatch) {
                const oKept = { ...node };
                oKept.highlighted = true;
                if (node.children?.length > 0) oKept.children = this._filterTree(node.children, sQuery, true);
                aResult.push(oKept);
            } else {
                const aFilteredChildren = node.children?.length > 0 ? this._filterTree(node.children, sQuery, false) : [];
                if (aFilteredChildren.length > 0) {
                    aResult.push({ ...node, highlighted: false, children: aFilteredChildren });
                }
            }
        }
        return aResult;
    }

    private _text(sKey: string, aArgs?: any[]): string {
        const oResourceModel = this.getOwnerComponent()?.getModel("i18n") as ResourceModel;
        return oResourceModel?.getResourceBundle
            ? (oResourceModel.getResourceBundle() as any).getText(sKey, aArgs)
            : sKey;
    }

    private _nodeMatches(node: any, sQuery: string): boolean {
        return (
            (node.id         && node.id.toLowerCase().includes(sQuery))         ||
            (node.title      && node.title.toLowerCase().includes(sQuery))      ||
            (node.type       && node.type.toLowerCase().includes(sQuery))       ||
            (node.providerId && node.providerId.toLowerCase().includes(sQuery))
        );
    }


    public formatProviderHighlight(sValue: string, sQuery: string): string {
        return this.formatHighlight(sValue || "BTP", sQuery);
    }

    public formatHighlight(sValue: string, sQuery: string): string {
        if (!sValue) return "";
        if (!sQuery) return this._escapeHtml(sValue);
        const iIdx = sValue.toLowerCase().indexOf(sQuery);
        if (iIdx === -1) return this._escapeHtml(sValue);
        return this._escapeHtml(sValue.substring(0, iIdx))
            + `<span style="background:#FFE066;color:#1a1a1a;font-weight:700;border-radius:2px;padding:0 2px;">${this._escapeHtml(sValue.substring(iIdx, iIdx + sQuery.length))}</span>`
            + this._escapeHtml(sValue.substring(iIdx + sQuery.length));
    }

    // convert tekens naar tekst (<, >, &, ")
    private _escapeHtml(s: string): string {
        return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }

    public onExpandAll(): void {
        (this.byId("roleTree") as TreeTable)?.expandToLevel(10);
    }

    public onCollapseAll(): void {
        (this.byId("roleTree") as TreeTable)?.collapseAll();
    }
}