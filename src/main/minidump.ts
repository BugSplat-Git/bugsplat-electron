const SIGNATURE = 0x504d444d;
const CRASHPAD_INFO_STREAM = 0x43500001;
const MISC_INFO_STREAM = 15;
/** `MINIDUMP_MISC1_PROCESS_ID`: the misc info stream holds the process id. */
const MISC_PROCESS_ID = 1;
const STRING_ANNOTATION = 1;

interface Location {
    size: number;
    rva: number;
}

export interface MinidumpUploadInfo {
    reportId: string;
    clientId: string;
    parameters: Record<string, string>;
    /** The id of the process the dump is of, when the dump holds it. */
    processId?: number;
}

function uuid(view: DataView, offset: number): string {
    const hex = (value: number, length: number): string => value.toString(16).padStart(length, '0');
    const bytes = Array.from({ length: 8 }, (_, i) => hex(view.getUint8(offset + 8 + i), 2));
    return [
        hex(view.getUint32(offset, true), 8),
        hex(view.getUint16(offset + 4, true), 4),
        hex(view.getUint16(offset + 6, true), 4),
        bytes.slice(0, 2).join(''),
        bytes.slice(2).join(''),
    ].join('-');
}

/** The fields Crashpad would upload with this minidump, read from its Crashpad info stream. */
export function readMinidumpUploadInfo(data: Uint8Array): MinidumpUploadInfo | null {
    try {
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        if (view.getUint32(0, true) !== SIGNATURE) {
            return null;
        }
        const decoder = new TextDecoder();
        const location = (offset: number): Location => ({
            size: view.getUint32(offset, true),
            rva: view.getUint32(offset + 4, true),
        });
        const bytes = (rva: number): Uint8Array => {
            const length = view.getUint32(rva, true);
            if (rva + 4 + length > data.byteLength) {
                throw new RangeError('string out of bounds');
            }
            return data.subarray(rva + 4, rva + 4 + length);
        };
        const text = (rva: number): string => decoder.decode(bytes(rva));
        const dictionary = (where: Location): Array<[string, string]> => {
            if (!where.size || !where.rva) {
                return [];
            }
            const count = view.getUint32(where.rva, true);
            // Checked before the array is allocated: a corrupt count could exhaust memory.
            if (where.rva + 4 + count * 8 > data.byteLength) {
                throw new RangeError('dictionary out of bounds');
            }
            return Array.from({ length: count }, (_, i) => {
                const entry = where.rva + 4 + i * 8;
                return [text(view.getUint32(entry, true)), text(view.getUint32(entry + 4, true))];
            });
        };

        const streams = view.getUint32(8, true);
        const directory = view.getUint32(12, true);
        let info: Location | null = null;
        let misc: Location | null = null;
        for (let i = 0; i < streams; i++) {
            const entry = directory + i * 12;
            const type = view.getUint32(entry, true);
            if (type === CRASHPAD_INFO_STREAM) {
                info = location(entry + 4);
            } else if (type === MISC_INFO_STREAM) {
                misc = location(entry + 4);
            }
        }
        if (!info) {
            return null;
        }

        // No prototype, so keys such as `constructor` are only present once inserted.
        const parameters: Record<string, string> = Object.create(null) as Record<string, string>;
        const insert = (key: string, value: string): void => {
            if (!(key in parameters)) {
                parameters[key] = value;
            }
        };
        for (const [key, value] of dictionary(location(info.rva + 36))) {
            insert(key, value);
        }
        const lists: string[] = [];
        const modules = location(info.rva + 44);
        const moduleCount = modules.rva ? view.getUint32(modules.rva, true) : 0;
        for (let i = 0; i < moduleCount; i++) {
            const module = location(modules.rva + 4 + i * 12 + 4);
            for (const [key, value] of dictionary(location(module.rva + 12))) {
                insert(key, value);
            }
            const list = location(module.rva + 4);
            const listCount = list.rva ? view.getUint32(list.rva, true) : 0;
            for (let j = 0; j < listCount; j++) {
                lists.push(text(view.getUint32(list.rva + 4 + j * 4, true)));
            }
            const objects = location(module.rva + 20);
            const objectCount = objects.rva ? view.getUint32(objects.rva, true) : 0;
            for (let j = 0; j < objectCount; j++) {
                const entry = objects.rva + 4 + j * 12;
                if (view.getUint16(entry + 4, true) !== STRING_ANNOTATION) {
                    continue;
                }
                insert(
                    text(view.getUint32(entry, true)),
                    decoder.decode(bytes(view.getUint32(entry + 8, true))),
                );
            }
        }
        if (lists.length) {
            parameters.list_annotations = lists.join('\n');
        }
        const clientId = uuid(view, info.rva + 20);
        parameters.guid = clientId;
        // MINIDUMP_MISC_INFO: its size, its flags, then the process id.
        const processId =
            misc &&
            misc.size >= 12 &&
            misc.rva + 12 <= data.byteLength &&
            view.getUint32(misc.rva + 4, true) & MISC_PROCESS_ID
                ? view.getUint32(misc.rva + 8, true)
                : undefined;
        return {
            reportId: uuid(view, info.rva + 4),
            clientId,
            parameters,
            ...(processId === undefined ? {} : { processId }),
        };
    } catch {
        return null;
    }
}
