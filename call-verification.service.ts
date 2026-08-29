import { Inject, Injectable, Logger } from '@nestjs/common';
import type { CalleClient, Call, CreateCallInput } from '@call-e/calle';
import { CALLE_CLIENT } from './calle-client.provider';
import { OrderStatus } from './orders/order-status.enum';
import { CreateOrderDto } from './create-order.dto';
export interface CallVerificationResult {
  status: OrderStatus;
  rawCallStatus: string;
  summary: string;
  correctedAddress?: string;
  declineReason?: string;
}

/**
 * JSON Schema passed to CALL-E as `resultSchema`. CALL-E's agent fills this
 * in from the conversation and returns it on `call.structuredResult`, so we
 * never have to regex-parse a transcript to know what happened on the call.
 */
const ORDER_CONFIRMATION_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    outcome: {
      type: 'string',
      enum: ['confirmed', 'declined', 'address_mismatch'],
      description:
        'confirmed = customer wants the order and address is correct. ' +
        'declined = customer no longer wants the order. ' +
        'address_mismatch = customer wants the order but the delivery address is wrong.',
    },
    correctedAddress: {
      type: 'string',
      description: 'Only set when outcome is address_mismatch - the correct address as stated by the customer.',
    },
    declineReason: {
      type: 'string',
      description: 'Only set when outcome is declined - a one-sentence reason, if the customer gave one.',
    },
  },
  required: ['outcome'],
};

@Injectable()
export class CallVerificationService {
  private readonly logger = new Logger(CallVerificationService.name);

  constructor(@Inject(CALLE_CLIENT) private readonly calle: CalleClient) {}

  /**
   * Places an outbound call to the customer to confirm the order before a
   * rider is dispatched. Returns a structured OrderStatus so the rest of the
   * app never has to deal with raw call transcripts.
   */
  async confirmOrder(order: CreateOrderDto): Promise<CallVerificationResult> {
    const input: CreateCallInput = {
      task: this.buildTaskPrompt(order),
      recipient: {
        phone: order.phoneNumber,
        name: order.customerName,
      },
      resultSchema: ORDER_CONFIRMATION_RESULT_SCHEMA,
      policy: {
        // A failed COD delivery costs money whether or not we left a
        // voicemail explaining ourselves, so keep the call itself short.
        voicemail: 'do_not_leave',
        maxAttempts: 2,
      },
      metadata: {
        source: 'dispatchcheck',
        itemDescription: order.itemDescription,
      },
    };

    this.logger.log(
      `Placing confirmation call to ${order.phoneNumber} for order: ${order.itemDescription}`,
    );

    const call = await this.calle.calls.createAndWait(input);

    this.logger.log(
      `Call ${call.id} finished with status=${call.status} structuredResult=${JSON.stringify(
        call.structuredResult,
      )}`,
    );

    return this.interpretResult(call);
  }

  private buildTaskPrompt(order: CreateOrderDto): string {
    return [
      `You are calling on behalf of a seller to confirm an order before it is dispatched for delivery.`,
      `Order: ${order.itemDescription}, price ${order.price} ${order.currency ?? 'NGN'}.`,
      `Delivery address on file: ${order.deliveryAddress}.`,
      `Speak with ${order.customerName}. Politely confirm: `,
      `(1) they still want this order, `,
      `(2) the delivery address above is correct, `,
      `(3) they will be available to receive it today.`,
      `If they no longer want the order, ask for a one-sentence reason and end the call politely.`,
      `If the address is wrong, ask them to state the correct address in full.`,
      `Keep the call short and friendly. Fill in the result schema based on what they say.`,
    ].join(' ');
  }

  /**
   * Prefers the structured result CALL-E's agent explicitly filled in.
   * Falls back to the call-level status/failureCode for calls that never
   * connected (no answer, switched off, provider failure, etc) - those
   * never get a chance to produce a structuredResult at all.
   */
  private interpretResult(call: Call): CallVerificationResult {
    const structured = call.structuredResult as
      | { outcome?: string; correctedAddress?: string; declineReason?: string }
      | null;

    if (structured?.outcome === 'confirmed') {
      return {
        status: OrderStatus.CONFIRMED,
        rawCallStatus: call.status,
        summary: call.summary ?? '',
      };
    }
    if (structured?.outcome === 'declined') {
      return {
        status: OrderStatus.DECLINED,
        rawCallStatus: call.status,
        summary: call.summary ?? '',
        declineReason: structured.declineReason,
      };
    }
    if (structured?.outcome === 'address_mismatch') {
      return {
        status: OrderStatus.ADDRESS_MISMATCH,
        rawCallStatus: call.status,
        summary: call.summary ?? '',
        correctedAddress: structured.correctedAddress,
      };
    }

    // No usable structured result - almost always means the call never
    // connected (no answer, switched off, voicemail, provider failure).
    // Fail safe: never let an unconfirmed order look dispatchable.
    this.logger.warn(
      `Call ${call.id} produced no structured outcome (status=${call.status}, ` +
        `failureCode=${call.failureCode ?? 'none'}). Treating as UNREACHABLE.`,
    );
    return {
      status: OrderStatus.UNREACHABLE,
      rawCallStatus: call.status,
      summary: call.summary ?? call.failureMessage ?? 'No answer or call could not be completed.',
    };
  }
}
