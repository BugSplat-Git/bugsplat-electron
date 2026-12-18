export interface FakeMinidump {
    reportId?: string;
    clientId?: string;
    process?: Record<string, string>;
    module?: Record<string, string>;
    lists?: string[];
    objects?: Record<string, string>;
    /** The process the dump is of: adds a misc info stream that holds it. */
    processId?: number;
}

/** A minimal minidump with only a Crashpad info stream, laid out as Crashpad writes it. */
export function buildMinidump(dump: FakeMinidump = {}): Uint8Array {
    const chunks: Buffer[] = [];
    let offset = 0;
    const put = (buffer: Buffer): number => {
        const at = offset;
        chunks.push(buffer);
        offset += buffer.length;
        const pad = (4 - (buffer.length % 4)) % 4;
        if (pad) {
            chunks.push(Buffer.alloc(pad));
            offset += pad;
        }
        return at;
    };
    const u32 = (...values: number[]): Buffer => {
        const buffer = Buffer.alloc(values.length * 4);
        values.forEach((value, i) => buffer.writeUInt32LE(value, i * 4));
        return buffer;
    };
    const string = (text: string): number => {
        const bytes = Buffer.from(text, 'utf8');
        return put(Buffer.concat([u32(bytes.length), bytes, Buffer.alloc(1)]));
    };
    const uuid = (text: string): Buffer => {
        const hex = text.replace(/-/g, '');
        const buffer = Buffer.from(hex, 'hex');
        return Buffer.concat([
            Buffer.from(buffer.subarray(0, 4)).reverse(),
            Buffer.from(buffer.subarray(4, 6)).reverse(),
            Buffer.from(buffer.subarray(6, 8)).reverse(),
            buffer.subarray(8),
        ]);
    };
    const dictionary = (entries: Record<string, string> = {}): [number, number] => {
        const pairs = Object.entries(entries).map(([key, value]) => [string(key), string(value)]);
        const body = u32(pairs.length, ...pairs.flat());
        return [body.length, put(body)];
    };

    put(Buffer.alloc(32));
    const [processSize, processRva] = dictionary(dump.process);
    const [moduleSize, moduleRva] = dictionary(dump.module);
    const listRvas = (dump.lists ?? []).map(string);
    const listBody = u32(listRvas.length, ...listRvas);
    const listRva = put(listBody);
    const objectEntries = Object.entries(dump.objects ?? {}).map(([name, value]) => {
        const nameRva = string(name);
        const bytes = Buffer.from(value, 'utf8');
        const valueRva = put(Buffer.concat([u32(bytes.length), bytes]));
        const entry = Buffer.alloc(12);
        entry.writeUInt32LE(nameRva, 0);
        entry.writeUInt16LE(1, 4);
        entry.writeUInt32LE(valueRva, 8);
        return entry;
    });
    const objectsBody = Buffer.concat([u32(objectEntries.length), ...objectEntries]);
    const objectsRva = put(objectsBody);
    const moduleInfo = u32(
        1,
        listBody.length,
        listRva,
        moduleSize,
        moduleRva,
        objectsBody.length,
        objectsRva,
    );
    const moduleInfoRva = put(moduleInfo);
    const moduleList = u32(1, 0, moduleInfo.length, moduleInfoRva);
    const moduleListRva = put(moduleList);
    const info = Buffer.concat([
        u32(1),
        uuid(dump.reportId ?? '11111111-2222-3333-4444-555555555555'),
        uuid(dump.clientId ?? 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
        u32(processSize, processRva, moduleList.length, moduleListRva),
    ]);
    const infoRva = put(info);
    const streams = [u32(0x43500001, info.length, infoRva)];
    if (dump.processId !== undefined) {
        // MINIDUMP_MISC_INFO: its size, flags (the process id is valid), the process id.
        const misc = u32(24, 1, dump.processId, 0, 0, 0);
        streams.push(u32(15, misc.length, put(misc)));
    }
    const directoryRva = put(Buffer.concat(streams));

    const file = Buffer.concat(chunks);
    file.writeUInt32LE(0x504d444d, 0);
    file.writeUInt32LE(0xa793, 4);
    file.writeUInt32LE(streams.length, 8);
    file.writeUInt32LE(directoryRva, 12);
    return new Uint8Array(file);
}
