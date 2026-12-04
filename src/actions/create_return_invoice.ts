import Repzo from "repzo";
import { EVENT, Config } from "../types";
import {
  _fetch,
  _create,
  _update,
  _delete,
  line_total_after_deduction,
} from "../util.js";
import { Service } from "repzo/src/types";
import { v4 as uuid } from "uuid";
import moment from "moment-timezone";

interface SAPInvoiceItem {
  ItemCode: string; // "010-LAG-PO0002";
  Quantity: number; // 10;
  TaxCode: string; // "S16";
  UnitPrice: number; // 383.824;
  DiscountPerc: string; // "0";
  LineTotal: number; // 3838.24;
  UomCode: number; // 3;
  Brand: null;
  Department: string; // "D6";
  Return_Reason?: string | number;
}

interface SAPInvoice {
  RepzoSerial: string; // serial_number.formatted: "INV-1021-4"
  RefNum: string; // advanced_serial_number || serial_number.formatted: "INV-1021-4",
  SalPersCode?: string; // "106", // Required
  DocDate: string; // "20211229",
  DocDueDate: string; // "20211229",
  ClientCode?: string; // "C00041", // Required
  DiscountPerc: string; // "0",
  Note?: string; // "",
  WarehouseCode?: string; //  "VS21"; // Required
  LinesDetails: SAPInvoiceItem[];
  U_ISTDQR?: string;
}

interface ReturnReason {
  sap_id: number; // 1,
  sap_name: string; // "Barcode Issue",
  repzo_name: string; // "Barcode issue",
  repzo_id: string; //"62b074972b332895edf114fc"
}

export const create_return_invoice = async (event: EVENT, options: Config) => {
  const repzo = new Repzo(options.data?.repzoApiKey, { env: options.env });
  const action_sync_id: string = event?.headers?.action_sync_id || uuid();
  const actionLog = new Repzo.ActionLogs(repzo, action_sync_id);
  let body: Service.FullInvoice.InvoiceSchema | any;
  try {
    // console.log("create_return_invoice");
    await actionLog.load(action_sync_id);

    body = event.body;
    try {
      if (body) body = JSON.parse(body);
    } catch (e) {}

    const repzo_serial_number = body?.serial_number?.formatted;
    try {
      await repzo.updateIntegrationMeta.create(
        [
          { key: "sync_to_sap_started", value: true },
          { key: "sync_to_sap_succeeded", value: false },
        ],
        { _id: body._id, type: "fullinvoices" }
      );
    } catch (e) {
      console.error(e);
    }

    await actionLog
      .addDetail(`Return Invoice - ${repzo_serial_number} => ${body?.sync_id}`)
      .addDetail(
        `Repzo => SAP: Started Create Return Invoice - ${repzo_serial_number}`
      )
      .commit();

    const SAP_HOST_URL = options.data?.sapHostUrl;
    if (!SAP_HOST_URL)
      throw `SAP Host Url is missing and Required: ${SAP_HOST_URL}`;

    const repzo_invoice: Service.FullInvoice.InvoiceSchema = body;

    // Get Return Reason
    let return_reasons: ReturnReason[] = options.data?.return_reasons;
    try {
      if (typeof return_reasons == "string")
        return_reasons = JSON.parse(return_reasons);
    } catch (e) {}

    // Get Repzo Rep
    let repzo_rep;
    if (repzo_invoice.creator.type == "rep") {
      repzo_rep = await repzo.rep.get(repzo_invoice?.creator?._id);
      if (!repzo_rep)
        throw `Rep with _id: ${repzo_invoice.creator._id} not found in Repzo`;
    }

    // Get Repzo Client
    const repzo_client = await repzo.client.get(repzo_invoice?.client_id);
    if (!repzo_client)
      throw `Client with _id: ${repzo_invoice.client_id} not found in Repzo`;

    // Get Repzo Warehouse
    const repzo_warehouse = await repzo.warehouse.get(
      repzo_invoice.origin_warehouse
    );
    if (!repzo_warehouse)
      throw `warehouse with _id: ${repzo_invoice.origin_warehouse} not found in Repzo`;

    const repzo_tax_ids: { [id: string]: true } = {};
    const repzo_measureunit_ids: { [id: string]: true } = {};
    const repzo_product_ids: { [id: string]: true } = {};

    repzo_invoice.return_items?.forEach((item: Service.Item.Schema) => {
      if (item) {
        repzo_tax_ids[item.tax?._id] = true;
        repzo_measureunit_ids[item.measureunit?._id] = true;
        repzo_product_ids[item.variant?.product_id as string] = true;
      }
    });

    const repzo_taxes = await repzo.patchAction.create(
      {
        slug: "tax",
        readQuery: [
          {
            key: "_id",
            value: Object.keys(repzo_tax_ids),
            operator: "in",
          },
        ],
      },
      { per_page: 50000 }
    );

    const repzo_measureunits = await repzo.patchAction.create(
      {
        slug: "measureunits",
        readQuery: [
          {
            key: "_id",
            value: Object.keys(repzo_measureunit_ids),
            operator: "in",
          },
        ],
      },
      { per_page: 50000 }
    );

    const repzo_products = await repzo.patchAction.create(
      {
        slug: "product",
        readQuery: [
          {
            key: "_id",
            value: Object.keys(repzo_product_ids),
            operator: "in",
          },
        ],
      },
      { per_page: 50000 }
    );

    // Prepare SAP_invoice_items
    const return_items = [];

    for (let i = 0; i < repzo_invoice?.return_items?.length; i++) {
      const item = repzo_invoice.return_items[i];

      // Get Repzo Tax
      const repzo_tax = repzo_taxes?.data?.find(
        (t) => t._id?.toString() == item.tax?._id?.toString()
      );
      if (!repzo_tax) throw `Tax with _id: ${item.tax._id} not found in Repzo`;

      // Get Repzo UoM
      const repzo_measureunit = repzo_measureunits?.data?.find(
        (m) => m._id?.toString() == item.measureunit?._id?.toString()
      );
      if (!repzo_measureunit)
        throw `Uom with _id: ${item.measureunit?._id} not found in Repzo`;

      // Get Repzo Product
      const repzo_product = repzo_products?.data?.find(
        (p) => p._id?.toString() == item.variant?.product_id?.toString()
      );
      if (!repzo_product)
        throw `Product with _id: ${item.measureunit._id} not found in Repzo`;

      // Get SAP return_reason
      const item_return_reason = return_reasons?.find(
        (r) => r.repzo_id === item.return_reason
      );

      return_items.push({
        ItemCode: item.variant.variant_name,
        Quantity: -1 * item.qty,
        TaxCode: repzo_tax.integration_meta.TaxCode,
        UnitPrice: (item.price * repzo_measureunit.factor) / 1000,
        DiscountPerc: "0",
        LineTotal: -1 * line_total_after_deduction(item),
        UomCode: repzo_measureunit.integration_meta.ALTUOMID,
        Brand: repzo_product.integration_meta?.BRAND, // "B1",
        Department:
          repzo_rep?.integration_meta?.DEPARTMENTCODE ||
          options.data?.DepartmentCode, // "D2"
        Return_Reason: item_return_reason?.sap_id,
      });
    }

    let WarehouseCode = repzo_warehouse.code;
    if (options.data?.virtualWarehouses?.consider_virtual_warehouse) {
      if (repzo_warehouse.integration_meta?.is_virtual_warehouse) {
        if (repzo_rep?.integration_meta?.USERWHSCODE) {
          WarehouseCode = repzo_rep.integration_meta.USERWHSCODE;
        }
      }
    }

    const sap_return_invoice: SAPInvoice = {
      RepzoSerial: repzo_invoice.serial_number.formatted,
      RefNum:
        repzo_invoice.advanced_serial_number ||
        repzo_invoice.serial_number.formatted,
      SalPersCode: repzo_rep?.integration_id,
      DocDate: moment(repzo_invoice.issue_date, "YYYY-MM-DD").format(
        "YYYYMMDD"
      ),
      DocDueDate: moment(repzo_invoice.due_date, "YYYY-MM-DD").format(
        "YYYYMMDD"
      ),
      ClientCode: repzo_client.client_code,
      DiscountPerc: "0", // the document discount is already inside each LineTotal
      Note: repzo_invoice.comment,
      WarehouseCode: WarehouseCode || repzo_warehouse.code,
      LinesDetails: return_items,
      U_ISTDQR: repzo_invoice.ubl_qr
        ? repzo_invoice.ubl_qr
        : repzo_invoice.ubl_clearance_qr
        ? repzo_invoice.ubl_clearance_qr
        : undefined,
    };

    // console.dir(sap_return_invoice, { depth: null });

    actionLog.addDetail(
      `Repzo => SAP: Invoice - ${repzo_serial_number}`,
      sap_return_invoice
    );

    const result = await _create(
      SAP_HOST_URL,
      "/AddCreditMemo",
      sap_return_invoice
    );

    // console.log(result);

    try {
      await repzo.updateIntegrationMeta.create(
        [{ key: "sync_to_sap_succeeded", value: true }],
        { _id: body._id, type: "fullinvoices" }
      );
    } catch (e) {
      console.error(e);
    }

    await actionLog
      .addDetail(`SAP Responded with `, result)
      .addDetail(`Repzo => SAP: Return Invoice - ${repzo_serial_number}`)
      .setStatus("success")
      .setBody(repzo_invoice)
      .commit();
    return result;
  } catch (e: any) {
    //@ts-ignore
    console.error(e?.response || e);
    await actionLog.setStatus("fail", e).setBody(body).commit();
    throw e;
  }
};
