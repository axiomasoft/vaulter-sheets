import {WorkbookRoomClient, type WorkbookRoomSession} from '../../packages/realtime/src/client.ts';

declare global {
    interface Window {
        connectWorkbook(node: string, actor: number, endpoint?: string): WorkbookRoomClient;
        workbookClient?: WorkbookRoomClient;
        receipts: Record<string, string>;
        conflicts: Record<string, string>;
    }
}

window.receipts = {};
window.conflicts = {};
window.connectWorkbook = (node, actor, endpoint) => {
    window.workbookClient?.close();
    const client = new WorkbookRoomClient({
        async session(): Promise<WorkbookRoomSession> {
            const response = await fetch(`/api/vaulter-sheets/v1/workbooks/${node}/realtime/session`, {
                method: 'POST', headers: {'X-Fixture-Actor': String(actor)},
            });
            if (!response.ok) throw new Error('Room session unavailable');
            const {data} = await response.json();
            if (endpoint) data.endpoint = new URL(new URL(data.endpoint).pathname, endpoint).href;
            return data;
        },
        onState(state) {
            const output = document.getElementById('room')!;
            output.dataset.seq = String(state.seq);
            output.dataset.generation = String(state.generation);
            output.textContent = JSON.stringify(state.workbook);
        },
        onReceipt(receipt) { window.receipts[receipt.command_id] = receipt.receipt_id; },
        onConflict(intent, code) { window.conflicts[intent.command_id] = code; },
        onConnection(state) { document.getElementById('room')!.dataset.connection = state; },
    });
    client.connect();
    window.workbookClient = client;
    return client;
};

declare global {
    interface Window {
        mountRoomView: typeof mountRoomView;
        renderedA1(): unknown;
        editA1(): boolean;
    }
}

async function mountRoomView(workbook: import('../../packages/vue/src/api/workbooks').Workbook) {
    const {mountWorkbook} = await import('../../packages/vue/src/editor/mountWorkbook');
    const {FUniver} = await import('@univerjs/core/facade');
    const createApi = FUniver.newAPI;
    FUniver.newAPI = function (instance) {
        const api = createApi.call(this, instance);
        window.renderedA1 = () => api.getActiveWorkbook()?.getActiveSheet().getRange(0, 0).getCellData()?.v;
        window.editA1 = () => {
            const book = api.getActiveWorkbook()!;
            book.getActiveSheet().getRange(0, 0).activate();
            return book.startEditing() && book.isCellEditing();
        };
        return api;
    };
    try {
        const container = document.createElement('div');
        container.style.cssText = 'width:800px;height:500px';
        document.body.appendChild(container);
        mountWorkbook(container, workbook, () => true, () => {}, () => {}, {
            realtime: {
                session: async () => ({endpoint: 'ws://localhost/v1/rooms/render', generation: 1, token: 'fixture', mode: 'write'}),
                onState: () => { container.dataset.renders = String(Number(container.dataset.renders ?? 0) + 1); },
                onConflict: code => { container.dataset.conflict = code; },
            },
        });
    } finally {
        FUniver.newAPI = createApi;
    }
}
window.mountRoomView = mountRoomView;
