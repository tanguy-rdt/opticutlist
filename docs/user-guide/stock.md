# Stock and offcuts

[Documentation home](../README.md) / [User Guide](README.md)

Stock is material you physically own. A catalog reference describes a panel a supplier offers; it does not increase your stock until you explicitly record the panel as owned.

## Record panels you already own

If the panel is in your catalog:

1. Open **Catalog** and find the product under its supplier.
2. Click the product row's **Add to stock** action.
3. Enter the number of panels and confirm the addition.
4. Open **Stock** in the main sidebar to check the panels.

For a panel not represented by a catalog product:

1. Open **Stock** in the main sidebar and click **Add to stock**.
2. Choose an existing material and item type, then enter the dimensions, **Grain direction** and **Owned quantity**.
3. Click **Add stock item** and check the new item. If the material is missing, create the appropriate material through the Catalog workflow first.

Use this global Stock page to search, inspect, edit or delete owned items. Read confirmation messages carefully. A change may be rejected if another operation has already used or changed the item.

## Print labels

Open **More stock actions** (the ⋮ button beside **Add to stock**) and choose **Print labels** to open the batch label dialog. The menu remains available when Stock is empty, but label printing is disabled until an item is recorded. The dialog lists items in material groups and initially checks the stock matching the current material, search, type and grain filters. When filters are active, choose **Show all stock** to include the rest of inventory; those extra items remain unchecked. Use the per-material checkboxes or **Select all** / **Clear selection** to change the selection. Each item starts with its StockItem quantity as the copy count, capped at 100; a capped count is called out on that row. A document can contain up to 500 labels, and generation is blocked rather than silently dropping labels above that limit.

Each label has two vertically centered columns: the QR code on the left; material name, dimensions, item type and grain direction (when defined) on the right. Dimensions are one regular-weight, unbroken `length×width×thickness mm` line (for example, `800×300×9 mm`). The material name is **8 pt** below 50 mm wide and **9 pt** at 50 mm wide; other text starts at **6 pt** or **7 pt**, respectively, with 1.35 line height. The text column is sized for `2500×1250×19 mm`. If any dimension line is longer, the regular text size is reduced for the entire batch in 0.5 pt steps, down to 5 pt; if needed, the column widens and the QR code gets smaller. Dimensions still appear on one line; items that cannot fit at the minimum QR module size are identified before a PDF is produced. Material names are bold, wrap to at most three lines, and then ellipsize.

QR modules use whole 203-dpi printer dots (at least three), with at least 1 mm blank to the left, 1.5 mm between the black modules and text, and 1.5 mm above and below. Remaining horizontal space is shared around the code, with at least half between it and the text; the layout also leaves at least 0.5 mm at the right edge of the printable area. Every label in a batch uses the same QR version, position and size. Browser mode encodes only the StockItem ID; because Stock is stored in this browser, another device cannot open that record from the code. Server mode encodes the absolute `/stock?item=` link using the configured origin, base path and hash route; localhost/loopback links cannot be opened from another device. Server labels use error-correction level M unless level L produces a larger module size for the whole batch. The size applies to the whole batch: **40 × 30 mm** by default, **50 × 30 mm**, **50 × 40 mm**, or a custom size from **20–50 mm wide** and **20–80 mm high**. Each copy is a separate PDF page, with copies of the same item consecutive and items in the displayed list order. The preview shows one page at a time; Download PDF and Print use the same generated document.

Print opens the PDF in a new tab; use that viewer's print control and choose **100% / Actual size** (not Fit or Scale to page). Select the same paper size as the label in the printer driver. The layout reserves at most 48 mm of printable width for printers such as the Phomemo M110. Check alignment and scan quality with your printer before labeling a large quantity.

In a self-hosted server deployment, the QR code links to this Stock item in the app. A localhost or loopback link always resolves to the device scanning it, so a phone cannot open it even when it is on the same network; use a reachable server address explicitly configured for the deployment. In browser mode, Stock is stored only in that browser's IndexedDB, and the QR code contains only the StockItem ID—not the item's details or a link to the record. A server link to a removed item shows a message and never changes stock.

Label generation rereads the Stock item and material. If either is no longer available, generation reports an error. Printing, downloading and opening a link do not update inventory.

## Keep offcuts from a cutting plan

1. Open a project with a saved cutting result and select its **Stock** tab.
2. Expand a panel group with its chevron. Each group shows the number of offcuts.
3. Click an offcut row or its area in the drawing to inspect it. Hovering highlights the matching row and drawing area.
4. Tick its checkbox if you want to keep that offcut in physical stock.
5. Wait for **Synchronizing stock…** to finish. There is no separate Save or Apply button.
6. Open global **Stock** to find your kept offcuts.

Clicking or hovering a row does not tick its checkbox. Only the checkbox changes whether the offcut is kept. **Offcut 1**, **Offcut 2** and similar labels restart for each panel and are inspection labels, not permanent stock names.

Uncheck an offcut to remove it only when it has not already been used or changed elsewhere. A conflict message means the application cannot safely reverse that change. Keep the existing records and review which project used them.

## Reuse an offcut in another project

1. Open the other project's **Materials** tab.
2. Choose the offcut's material.
3. Select the offcut under **Stock**.
4. Enter compatible parts and optimize as usual.

An offcut cannot be used as a source panel in the same project that generated it. Stock availability also accounts for panels already allocated to a saved result; rerunning a project does not grant extra physical panels.

Deleting a project offers separate choices for keeping current stock or restoring its initial stock when safe. See [project deletion](projects.md#delete-a-project-carefully).

---

**Continue exploring:** [Import and export stock](files.md#import-or-export-stock) · [Materials](materials.md) · [Documentation home](../README.md)
