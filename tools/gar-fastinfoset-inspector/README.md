# GAR Fast Infoset inspector

The 1C regional `.FI` files are binary XML in the Fast Infoset format, not CSV/UTF-8 text. This tool uses the reference Java Fast Infoset parser and SAX events so it can inspect large files without building a DOM.

## Run

Requires JDK 17+ and Maven 3.9+.

```bash
mvn -q compile exec:java -Dexec.args="/path/to/78_ADDROBJ.FI"
```

The preview stops after a bounded number of SAX events / text characters. It prints element names and attributes, which reveals the actual schema and key fields before any database import.

## Important

- Run against the extracted `.FI` files, not the ZIP.
- No data is uploaded and no production D1 database is modified.
- After confirming the exact XML element/attribute names and relationships, implement a separate streaming importer with explicit filters for region 78 and current records.
