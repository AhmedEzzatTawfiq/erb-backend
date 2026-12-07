import { ConflictException, Injectable, NotFoundException, Query } from '@nestjs/common';
import { CreateProductDto } from './dto/create-product.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryBuilder, Repository } from 'typeorm';
import { Product } from './entities/product.entity';
import { AdjustStockDto } from './dto/adjust-stock.dto';
import { GetProductsQueryDto } from './dto/get-products-query.dto';
import { CategoriesService } from 'src/categories/categories.service';
import { OrderLine } from 'src/orders/entities/order-line.entity';
import { CloudinaryService } from 'src/cloudinary/cloudinary.service';
import { RedisService } from 'src/redis/redis.service';

@Injectable()
export class ProductsService {
  constructor(
    @InjectRepository(Product)
    private readonly productRepository: Repository<Product>,

    @InjectRepository(OrderLine)
    private readonly orderLineRepository: Repository<OrderLine>,

    private readonly categoriesService: CategoriesService,

    private readonly cloudinaryService: CloudinaryService,

    private readonly redisService: RedisService,
  ) { }

  async create(createProductDto: CreateProductDto) {
    const existingProduct = await this.productRepository.findOne({
      where: {
        sku: createProductDto.sku,
      },
    });

    if (existingProduct) {
      throw new ConflictException('Product with this SKU already exists');
    }

    await this.categoriesService.findOne(createProductDto.categoryId);

    const product = this.productRepository.create(createProductDto);
    const saved = await this.productRepository.save(product);
    await this.invalidateProductsListCache();
    return saved;
  }

  async uploadAvatar(id: string, file: Express.Multer.File) {

    const product = await this.findOne(id);

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const oldPublicId = product.avatarPublicId;

    const newAvatar = await this.cloudinaryService.uploadImage(file, 'erb/products');

    try {

      product.avatar = newAvatar.url;
      product.avatarPublicId = newAvatar.publicId;

      const updatedProduct = await this.productRepository.save(product);
      await this.invalidateProductsListCache();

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

      return updatedProduct;

    } catch (error) {
      await this.cloudinaryService.deleteImage(newAvatar.publicId);

      throw error;
    }

  }

  async deleteAvatar(id: string) {
    const product = await this.findOne(id);

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const oldPublicId = product.avatarPublicId;

    if (!oldPublicId) {
      return product;
    }

    try {
      await this.cloudinaryService.deleteImage(oldPublicId);

      product.avatar = null;
      product.avatarPublicId = null;

      await this.productRepository.save(product);
      await this.invalidateProductsListCache();

      return product;

    } catch (error) {
      throw error;
    }
  }

  async findAll(query: GetProductsQueryDto) {
    const cacheKey = await this.redisService.buildVersionedKey(
      'products:list',
      'products:version',
      {
        page: query.page ?? 1,
        limit: query.limit ?? 10,
        search: query.search?.trim() ?? '',
        categoryId: query.categoryId ?? '',
        lowStock: Boolean(query.lowStock),
      },
    );

    return this.redisService.getOrSetWithLock(cacheKey, 300, () =>
      this.fetchProductsFromDatabase(query),
    );
  }

  private async fetchProductsFromDatabase(query: GetProductsQueryDto) {
    const { page, limit, search, categoryId, lowStock } = query;

    const skip = (page - 1) * limit;

    const queryBuilder = this.productRepository
      .createQueryBuilder('product')
      .leftJoinAndSelect('product.category', 'category');

    if (search) {
      queryBuilder.andWhere('(product.name ILIKE :search OR product.sku ILIKE :search)', {
        search: `%${search}%`,
      });
    }

    if (categoryId) {
      queryBuilder.andWhere('product.categoryId = :categoryId', {
        categoryId,
      });
    }

    if (lowStock) {
      queryBuilder.andWhere('product.stockQuantity <= product.reorderLevel');
    }

    queryBuilder
      .skip(skip)
      .take(limit)
      .orderBy('product.createdAt', 'DESC');

    const [products, total] = await queryBuilder.getManyAndCount();


    return {
      products,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  private async invalidateProductsListCache() {
    await Promise.all([
      this.redisService.bumpVersion('products:version'),
      this.redisService.bumpVersion('dashboard:version'),
    ]);
  }

  async findOne(id: string) {
    const product = await this.productRepository.findOne({
      where: { id },
      relations: { category: true },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    return product;
  }

  async update(id: string, updateProductDto: UpdateProductDto) {
    const product = await this.findOne(id);

    if (updateProductDto.sku) {
      const existingProduct = await this.productRepository.findOne({
        where: {
          sku: updateProductDto.sku,
        },
      });

      if (existingProduct && existingProduct.id !== id) {
        throw new ConflictException('Product with this SKU already exists');
      }
    }

    if (updateProductDto.categoryId) {
      await this.categoriesService.findOne(updateProductDto.categoryId);
    }

    Object.assign(product, updateProductDto);
    const saved = await this.productRepository.save(product);
    await this.invalidateProductsListCache();
    return saved;
  }

  async remove(id: string) {
    const product = await this.findOne(id);

    const orderLineCount = await this.orderLineRepository.count({
      where: {
        productId: id,
      }
    })

    if (orderLineCount > 0) {
      await this.productRepository.softRemove(product);
      await this.invalidateProductsListCache();

      return {
        message: 'Product archived successfully'
      }
    }

    await this.productRepository.softRemove(product);
    await this.invalidateProductsListCache();

    return {
      message: 'Product deleted successfully',
    };
  }

  async adjustStock(id: string, adjustStockDto: AdjustStockDto) {
    const product = await this.findOne(id);

    const newStock = product.stockQuantity + adjustStockDto.quantity;

    if (newStock < 0) {
      throw new ConflictException('Not Enough Stock');
    }

    product.stockQuantity = newStock;

    await this.productRepository.save(product);
    await this.invalidateProductsListCache();

    return {
      message: 'Stock adjusted successfully',
      product,
      newStock: product.stockQuantity,
    };
  }
}
