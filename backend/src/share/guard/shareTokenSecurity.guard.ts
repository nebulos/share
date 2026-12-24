import {
  ExecutionContext,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Request } from "express";
import * as moment from "moment";
import { PrismaService } from "src/prisma/prisma.service";
import { ShareService } from "src/share/share.service";
import { ConfigService } from "src/config/config.service";
import { ShareSecurityGuard } from "./shareSecurity.guard";

@Injectable()
export class ShareTokenSecurity extends ShareSecurityGuard {
  constructor(
    private tokenPrisma: PrismaService,
    shareService: ShareService,
    configService: ConfigService,
  ) {
    super(shareService, tokenPrisma, configService);
  }

  async canActivate(context: ExecutionContext) {
    const request: Request = context.switchToHttp().getRequest();
    const shareId = Object.prototype.hasOwnProperty.call(
      request.params,
      "shareId",
    )
      ? request.params.shareId
      : request.params.id;

    const share = await this.tokenPrisma.share.findUnique({
      where: { id: shareId },
      include: { security: true, reverseShare: true },
    });

    if (
      !share ||
      (moment().isAfter(share.expiration) &&
        !moment(share.expiration).isSame(0))
    )
      throw new NotFoundException("Share not found");

    if (share.reverseShare && !share.reverseShare.publicAccess) {
      await this.checkReverseShareAccess(context, share);
    }

    return true;
  }
}
