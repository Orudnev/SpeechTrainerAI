package com.speechtrainerai.asr;

import org.junit.Test;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

public class VoskGrammarWavReaderTest {
    @Test
    public void readsPcmAfterAdditionalListChunkAndResamplesIncrementally() throws Exception {
        byte[] wav = wav(1, 1, 24000, 16, new byte[]{(byte) 0xe8, 0x03, (byte) 0xd0, 0x07, (byte) 0xb8, 0x0b});
        try (VoskGrammarDebugSession.PcmWavReader reader =
                     new VoskGrammarDebugSession.PcmWavReader(new ByteArrayInputStream(wav))) {
            assertEquals(24000, reader.info.sourceRate);
            assertEquals(3, reader.info.sourceSamples);
            assertEquals(2, reader.info.outputSamples);
            assertEquals("fmt ", reader.info.sourceChunks.get(0));
            assertEquals("LIST", reader.info.sourceChunks.get(1));
            assertEquals("data", reader.info.sourceChunks.get(2));

            short[] output = new short[1];
            assertEquals(1, reader.readResampled(output, 0, 1));
            assertEquals(1000, output[0]);
            assertEquals(1, reader.readResampled(output, 0, 1));
            assertEquals(2500, output[0]);
            assertEquals(0, reader.readResampled(output, 0, 1));
        }
    }

    @Test
    public void rejectsCompressedWavInsteadOfForwardingItAsPcm() throws Exception {
        byte[] wav = wav(3, 1, 24000, 16, new byte[]{0, 0});
        assertThrows(IllegalArgumentException.class,
                () -> new VoskGrammarDebugSession.PcmWavReader(new ByteArrayInputStream(wav)));
    }

    private static byte[] wav(int format, int channels, int sampleRate, int bits, byte[] pcm) throws IOException {
        ByteArrayOutputStream chunks = new ByteArrayOutputStream();
        writeAscii(chunks, "fmt ");
        write32(chunks, 16);
        write16(chunks, format);
        write16(chunks, channels);
        write32(chunks, sampleRate);
        write32(chunks, sampleRate * channels * bits / 8);
        write16(chunks, channels * bits / 8);
        write16(chunks, bits);
        writeAscii(chunks, "LIST");
        write32(chunks, 4);
        writeAscii(chunks, "INFO");
        writeAscii(chunks, "data");
        write32(chunks, pcm.length);
        chunks.write(pcm);

        ByteArrayOutputStream wav = new ByteArrayOutputStream();
        writeAscii(wav, "RIFF");
        write32(wav, chunks.size() + 4);
        writeAscii(wav, "WAVE");
        chunks.writeTo(wav);
        return wav.toByteArray();
    }

    private static void writeAscii(ByteArrayOutputStream out, String value) throws IOException {
        out.write(value.getBytes("US-ASCII"));
    }

    private static void write16(ByteArrayOutputStream out, int value) {
        out.write(value & 0xff);
        out.write((value >>> 8) & 0xff);
    }

    private static void write32(ByteArrayOutputStream out, int value) {
        write16(out, value & 0xffff);
        write16(out, (value >>> 16) & 0xffff);
    }
}
