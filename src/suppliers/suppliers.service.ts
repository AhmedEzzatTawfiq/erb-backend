import {
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Supplier } from './entities/supplier.entity';

import { CreateSupplierDto } from './dto/create-supplier.dto';
import { UpdateSupplierDto } from './dto/update-supplier.dto';
import { GetSuppliersQueryDto } from './dto/get-suppliers-query.dto';
import { CloudinaryService } from 'src/cloudinary/cloudinary.service';
import { RedisService } from 'src/redis/redis.service';

@Injectable()
export class SuppliersService {
  constructor(
    @InjectRepository(Supplier)
    private readonly supplierRepository: Repository<Supplier>,

    private readonly cloudinaryService: CloudinaryService,

    private readonly redisService: RedisService,
  ) { }

  async create(createSupplierDto: CreateSupplierDto) {
    const supplier = this.supplierRepository.create(createSupplierDto);

    const saved = await this.supplierRepository.save(supplier);
    await this.invalidateSuppliersListCache();
    return saved;
  }

  async uploadAvatar(id: string, file: Express.Multer.File) {

    const supplier = await this.findOne(id);

    if (!supplier) {
      throw new NotFoundException('Supplier not found');
    }

    const oldPublicId = supplier.avatarPublicId;

    const newAvatar = await this.cloudinaryService.uploadImage(file, 'erb/suppliers');

    try {

      supplier.avatar = newAvatar.url;
      supplier.avatarPublicId = newAvatar.publicId;

      const updatedSupplier = await this.supplierRepository.save(supplier);
      await this.invalidateSuppliersListCache();

      if (oldPublicId) {
        try {
          await this.cloudinaryService.deleteImage(
            oldPublicId,
          );
        } catch (error) {
          console.error(
            'Failed to delete old avatar:',
            error,
          );
        }
      }

      return updatedSupplier;

    } catch (error) {
      await this.cloudinaryService.deleteImage(newAvatar.publicId);

      throw error;
    }

  }

  async deleteAvatar(id: string) {
    const supplier = await this.findOne(id);

    if (!supplier) {
      throw new NotFoundException('Supplier not found');
    }

    const oldPublicId = supplier.avatarPublicId;

    if (!oldPublicId) {
      return supplier;
    }

    try {
      await this.cloudinaryService.deleteImage(oldPublicId);

      supplier.avatar = null;
      supplier.avatarPublicId = null;

      await this.supplierRepository.save(supplier);
      await this.invalidateSuppliersListCache();

      return supplier;

    } catch (error) {
      throw error;
    }
  }

  async findAll(query?: GetSuppliersQueryDto) {
    const cacheKey = await this.redisService.buildVersionedKey(
      'suppliers:list',
      'suppliers:version',
      {
        page: query?.page ?? 1,
        limit: query?.limit ?? 10,
        search: query?.search?.trim() ?? '',
        status: query?.status ?? 'all',
        sortField: query?.sortField ?? 'companyName',
        sortOrder: query?.sortOrder ?? 'asc',
      },
    );

    return this.redisService.getOrSetWithLock(cacheKey, 300, () =>
      this.fetchSuppliersFromDatabase(query),
    );
  }

  private async fetchSuppliersFromDatabase(query?: GetSuppliersQueryDto) {
    const page = query?.page ?? 1;
    const limit = query?.limit ?? 10;
    const search = query?.search;
    const status = query?.status;
    const sortField = query?.sortField ?? 'companyName';
    const sortOrder = query?.sortOrder ?? 'asc';

    const skip = (page - 1) * limit;

    const queryBuilder = this.supplierRepository
      .createQueryBuilder('supplier')
      .leftJoinAndSelect('supplier.category', 'category')
      .where('(supplier.isDeleted = false OR supplier.isDeleted IS NULL)');

    if (search) {
      queryBuilder.andWhere(
        '(supplier.companyName ILIKE :search OR supplier.contactName ILIKE :search OR supplier.email ILIKE :search OR supplier.phone ILIKE :search)',
        { search: `%${search}%` },
      );
    }

    if (status) {
      queryBuilder.andWhere('supplier.status = :status', { status });
    }

    const direction = sortOrder.toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
    const allowedSortFields = ['companyName', 'contactName', 'email', 'createdAt'];
    const orderColumn = allowedSortFields.includes(sortField) ? sortField : 'companyName';

    queryBuilder
      .orderBy(`supplier.${orderColumn}`, direction)
      .skip(skip)
      .take(limit);

    const [suppliers, total] = await queryBuilder.getManyAndCount();

    return {
      data: suppliers,
      meta: {
        total,
        totalCount: total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: string) {
    const supplier = await this.supplierRepository
      .createQueryBuilder('supplier')
      .leftJoinAndSelect('supplier.category', 'category')
      .where('supplier.id = :id', { id })
      .andWhere('(supplier.isDeleted = false OR supplier.isDeleted IS NULL)')
      .getOne();

    if (!supplier) {
      throw new NotFoundException('Supplier not found');
    }

    return supplier;
  }

  async update(id: string, updateSupplierDto: UpdateSupplierDto) {
    const supplier = await this.findOne(id);

    Object.assign(supplier, updateSupplierDto);

    const saved = await this.supplierRepository.save(supplier);
    await this.invalidateSuppliersListCache();
    return saved;
  }

  async remove(id: string) {
    const supplier = await this.findOne(id);

    supplier.isDeleted = true;
    await this.supplierRepository.save(supplier);
    await this.invalidateSuppliersListCache();

    return {
      message: 'Supplier deleted successfully',
    };
  }

  private async invalidateSuppliersListCache() {
    await this.redisService.bumpVersion('suppliers:version');
  }
}
