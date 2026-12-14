package ru.broasted.gar;

import com.sun.xml.fastinfoset.sax.SAXDocumentParser;
import org.xml.sax.Attributes;
import org.xml.sax.SAXException;
import org.xml.sax.helpers.DefaultHandler;

import java.io.BufferedInputStream;
import java.io.FileInputStream;
import java.nio.file.Path;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Streaming diagnostic for 1C GAR .FI files (Fast Infoset binary XML).
 * Prints a bounded XML-like preview; it never builds a DOM or loads the
 * complete document into memory.
 */
public final class Inspect {
    private static final int MAX_EVENTS = 180;
    private static final int MAX_TEXT = 12_000;

    public static void main(String[] args) throws Exception {
        if (args.length != 1) {
            System.err.println("Usage: mvn -q exec:java -Dexec.args=\"/path/to/78_ADDROBJ.FI\"");
            System.exit(2);
        }
        Path path = Path.of(args[0]);
        System.out.println("FILE=" + path.getFileName() + " SIZE=" + java.nio.file.Files.size(path));
        SAXDocumentParser parser = new SAXDocumentParser();
        Preview handler = new Preview();
        parser.setContentHandler(handler);
        try (var in = new BufferedInputStream(new FileInputStream(path.toFile()), 64 * 1024)) {
            parser.parse(new org.xml.sax.InputSource(in));
        } catch (PreviewComplete done) {
            // Expected: enough structure was collected.
        }
        System.out.println("\n--- preview complete ---");
    }

    private static final class Preview extends DefaultHandler {
        private final AtomicInteger events = new AtomicInteger();
        private int textChars;
        private int depth;

        private void count() throws PreviewComplete {
            if (events.incrementAndGet() >= MAX_EVENTS || textChars >= MAX_TEXT) {
                throw new PreviewComplete();
            }
        }

        @Override public void startDocument() { System.out.println("<?document?>"); }
        @Override public void startElement(String uri, String local, String qName, Attributes attrs) throws SAXException {
            count();
            depth++;
            String name = qName == null || qName.isEmpty() ? local : qName;
            StringBuilder line = new StringBuilder("  ".repeat(Math.min(depth - 1, 8))).append('<').append(name);
            for (int i = 0; i < attrs.getLength(); i++) {
                line.append(' ').append(attrs.getQName(i)).append("=\"")
                    .append(escape(attrs.getValue(i))).append('"');
            }
            line.append('>');
            emit(line.toString());
        }
        @Override public void endElement(String uri, String local, String qName) throws SAXException {
            count();
            String name = qName == null || qName.isEmpty() ? local : qName;
            emit("  ".repeat(Math.min(Math.max(depth - 1, 0), 8)) + "</" + name + ">");
            depth = Math.max(0, depth - 1);
        }
        @Override public void characters(char[] ch, int start, int length) throws SAXException {
            if (length <= 0) return;
            count();
            int take = Math.min(length, MAX_TEXT - textChars);
            if (take > 0) {
                emit(escape(new String(ch, start, take)));
                textChars += take;
            }
        }
        private void emit(String value) {
            System.out.println(value);
        }
        private static String escape(String s) {
            return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                    .replace("\"", "&quot;").replace("\r", "&#13;").replace("\n", "&#10;");
        }
    }

    private static final class PreviewComplete extends SAXException {
        private static final long serialVersionUID = 1L;
    }
}