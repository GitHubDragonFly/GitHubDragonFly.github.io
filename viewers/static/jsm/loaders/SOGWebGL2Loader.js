import { FileLoader, Loader, LoaderUtils } from 'three';
import { unzipSync } from 'three/addons/libs/fflate.module.js';

const SH_C0 = 0.28209479177387814;
const INV_SQRT2 = 0.7071067811865475;
const HALF_PI = Math.PI * 0.5;

/**
 * Decodes a WebP Uint8Array into raw RGBA Uint8ClampedArray pixel data.
 * Uses OffscreenCanvas when available, falling back to an HTMLCanvasElement.
 *
 * @private
 * @param {Uint8Array} webpBytes
 * @return {Promise<Uint8ClampedArray>}
 */
async function decodeWebPToRGBA( webpBytes ) {

	if ( ! webpBytes ) {

		throw new Error( 'THREE.SOGLoader: Missing WebP image bytes.' );

	}

	const blob = new Blob( [ webpBytes ], { type: 'image/webp' } );
	const bitmap = await createImageBitmap( blob );
	const { width, height } = bitmap;

	let canvas;

	if ( typeof OffscreenCanvas !== 'undefined' ) {

		canvas = new OffscreenCanvas( width, height );

	} else {

		canvas = document.createElement( 'canvas' );
		canvas.width = width;
		canvas.height = height;

	}

	const ctx = canvas.getContext( '2d' );
	ctx.drawImage( bitmap, 0, 0 );

	const imageData = ctx.getImageData( 0, 0, width, height );
	bitmap.close();

	return imageData.data;

}

/**
 * SOG v2: Unpacks a 26-bit smallest-three quaternion (w, x, y, z) -> [qx, qy, qz, qw].
 *
 * @private
 * @param {Uint8ClampedArray} data
 * @param {number} offset
 * @return {Array<number>}
 */
function unpackSOGQuaternionV2( data, offset ) {

	const r = data[ offset ];
	const g = data[ offset + 1 ];
	const b = data[ offset + 2 ];
	const mode = data[ offset + 3 ] - 252;

	const c0 = ( r / 255.0 - 0.5 ) * 2.0 * INV_SQRT2;
	const c1 = ( g / 255.0 - 0.5 ) * 2.0 * INV_SQRT2;
	const c2 = ( b / 255.0 - 0.5 ) * 2.0 * INV_SQRT2;

	const dropped = Math.sqrt( Math.max( 0.0, 1.0 - ( c0 * c0 + c1 * c1 + c2 * c2 ) ) );

	let qw, qx, qy, qz;

	if ( mode === 0 ) {

		qw = dropped; qx = c0; qy = c1; qz = c2;

	} else if ( mode === 1 ) {

		qw = c0; qx = dropped; qy = c1; qz = c2;

	} else if ( mode === 2 ) {

		qw = c0; qx = c1; qy = dropped; qz = c2;

	} else {

		qw = c0; qx = c1; qy = c2; qz = dropped;

	}

	return [ qx, qy, qz, qw ];

}

/**
 * SOG v3: Unpacks a 24-bit exponential map rotation from RGB bytes -> [qx, qy, qz, qw].
 *
 * @private
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @return {Array<number>}
 */
function unpackSOGQuaternionV3( r, g, b ) {

	const px = ( r - 128.0 ) / 127.0;
	const py = ( g - 128.0 ) / 127.0;
	const pz = ( b - 128.0 ) / 127.0;

	const radius = Math.hypot( px, py, pz );
	const theta = HALF_PI * radius;
	const k = radius > 0 ? Math.sin( theta ) / radius : 0;

	return [ px * k, py * k, pz * k, Math.cos( theta ) ];

}

/**
 * Packs three float SH coefficients into the 24-bit Uint32 format expected by transcodeToSplatBuffer.
 *
 * @private
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @return {number}
 */
function packSH24( r, g, b ) {

	const rb = Math.max( 0, Math.min( 255, Math.round( ( r * 0.5 + 0.5 ) * 255.0 ) ) );
	const gb = Math.max( 0, Math.min( 255, Math.round( ( g * 0.5 + 0.5 ) * 255.0 ) ) );
	const bb = Math.max( 0, Math.min( 255, Math.round( ( b * 0.5 + 0.5 ) * 255.0 ) ) );

	return ( rb | ( gb << 8 ) | ( bb << 16 ) ) >>> 0;

}

/**
 * Checks whether a buffer starts with the JSON `{` character (ignoring leading whitespace).
 *
 * @private
 * @param {ArrayBuffer} buffer
 * @return {boolean}
 */
function isJSONBuffer( buffer ) {

	const bytes = new Uint8Array( buffer );

	for ( let i = 0; i < Math.min( bytes.length, 64 ); i ++ ) {

		const c = bytes[ i ];

		if ( c === 0x20 || c === 0x09 || c === 0x0A || c === 0x0D ) continue;

		return c === 0x7B; // '{'

	}

	return false;

}

/**
 * Structured Gaussian Splat data payload returned by {@link SOGLoader#parse}.
 *
 * @typedef {Object} SOGSplatData
 * @property {number} count - Total number of Gaussian splats.
 * @property {Float32Array} positions - Flat XYZ center coordinates (`count * 3`).
 * @property {Float32Array} scales - Flat linear XYZ scales (`count * 3`).
 * @property {Float32Array} rotations - Flat XYZW quaternion rotations (`count * 4`).
 * @property {Uint8ClampedArray} colors - Flat RGBA colors (`count * 4`).
 * @property {Object} sphericalHarmonics - Packed higher-order spherical harmonics bands.
 * @property {?Uint32Array} sphericalHarmonics.sh1 - Band 1 packed SH coefficients, or `null`.
 * @property {?Uint32Array} sphericalHarmonics.sh2 - Band 2 packed SH coefficients, or `null`.
 * @property {?Uint32Array} sphericalHarmonics.sh3 - Band 3 packed SH coefficients, or `null`.
 */

/**
 * A loader for PlayCanvas Spatially Ordered Gaussians (`.sog`) files.
 * Supports both single-file `.sog` ZIP bundles and unbundled `meta.json` manifests (v2 and v3).
 *
 * Custom WebGL2 version for use with gsplat/pmndrs splat loaders via custom `splatTranscoder`.
 *
 * ```js
 * const loader = new SOGLoader();
 * const data = await loader.loadAsync( './models/splat/example.sog' );
 * ```
 *
 * @augments Loader
 * @three_import import { SOGLoader } from 'path/to/SOGWebGL2Loader.js';
 */
class SOGLoader extends Loader {

	/**
	 * Constructs a new SOG loader.
	 *
	 * @param {LoadingManager} [manager] - The loading manager.
	 */
	constructor( manager ) {

		super( manager );

	}

	/**
	 * Starts loading from the given URL and passes the loaded splat data to
	 * the `onLoad()` callback.
	 *
	 * @param {string} url - The path/URL of the `.sog` or `meta.json` file to be loaded.
	 * @param {function(Object)} onLoad - Executed when the loading process has been finished.
	 * @param {onProgressCallback} onProgress - Executed while the loading is in progress.
	 * @param {onErrorCallback} onError - Executed when errors occur.
	 */
	load( url, onLoad, onProgress, onError ) {

		const scope = this;
		const resourcePath = this.resourcePath || LoaderUtils.extractUrlBase( url );

		const loader = new FileLoader( this.manager );
		loader.setPath( this.path );
		loader.setResponseType( 'arraybuffer' );
		loader.setRequestHeader( this.requestHeader );
		loader.setWithCredentials( this.withCredentials );
		loader.load( url, function ( buffer ) {

			scope.parse( buffer, resourcePath ).then( onLoad ).catch( function ( e ) {

				if ( onError ) {

					onError( e );

				} else {

					console.error( e );

				}

				scope.manager.itemError( url );

			} );

		}, onProgress, onError );

	}

	/**
	 * Parses the given `.sog` archive or `meta.json` buffer asynchronously.
	 *
	 * @param {ArrayBuffer} buffer - The raw `.sog` ZIP archive or `meta.json` file buffer.
	 * @param {string} [resourcePath=''] - Base URL path used to resolve external WebP textures when parsing an unbundled `meta.json`.
	 * @return {Promise<Object>} Structured data object for use with custom splatTranscoder.
	 */
	async parse( buffer, resourcePath = '' ) {

		let meta;
		let resolveTextureBytes;

		if ( isJSONBuffer( buffer ) ) {

			// Unbundled mode: buffer is meta.json, fetch referenced .webp textures via FileLoader
			meta = JSON.parse( new TextDecoder().decode( buffer ) );

			const scope = this;
			resolveTextureBytes = function ( filename ) {

				return new Promise( function ( resolve, reject ) {

					const texLoader = new FileLoader( scope.manager );
					texLoader.setPath( resourcePath );
					texLoader.setResponseType( 'arraybuffer' );
					texLoader.setRequestHeader( scope.requestHeader );
					texLoader.setWithCredentials( scope.withCredentials );
					texLoader.load(
						filename,
						( texBuffer ) => resolve( new Uint8Array( texBuffer ) ),
						undefined,
						reject
					);

				} );

			};

		} else {

			// Bundled mode: buffer is a ZIP archive containing meta.json and .webp textures
			const files = unzipSync( new Uint8Array( buffer ) );

			if ( ! files[ 'meta.json' ] ) {

				throw new Error( 'THREE.SOGLoader: Missing meta.json in .sog archive.' );

			}

			meta = JSON.parse( new TextDecoder().decode( files[ 'meta.json' ] ) );
			resolveTextureBytes = async ( filename ) => files[ filename ];

		}

		const version = meta.version || 2;
		const count = meta.count;

		// 1. Fetch & decode core WebP textures in parallel

		const [ meansLFile, meansUFile ] = meta.means.files;
		const [ scalesFile ] = meta.scales.files;
		const [ sh0File ] = meta.sh0.files;
		const hasQuatsFile = meta.quats && meta.quats.files && meta.quats.files.length > 0;

		const [
			meansLBytes,
			meansUBytes,
			quatsBytes,
			scalesBytes,
			sh0Bytes
		] = await Promise.all( [
			resolveTextureBytes( meansLFile ),
			resolveTextureBytes( meansUFile ),
			hasQuatsFile ? resolveTextureBytes( meta.quats.files[ 0 ] ) : Promise.resolve( null ),
			resolveTextureBytes( scalesFile ),
			resolveTextureBytes( sh0File )
		] );

		const [ meansL, meansU, quatsData, scalesData, sh0Data ] = await Promise.all( [
			decodeWebPToRGBA( meansLBytes ),
			decodeWebPToRGBA( meansUBytes ),
			decodeWebPToRGBA( quatsBytes ),
			decodeWebPToRGBA( scalesBytes ),
			decodeWebPToRGBA( sh0Bytes )
		] );

		// 2. Allocate output arrays matching transcodeToSplatBuffer contract

		const centers   = new Float32Array( count * 3 );
		const scales    = new Float32Array( count * 3 );
		const rotations = new Float32Array( count * 4 );
		const colors    = new Uint8ClampedArray( count * 4 );

		const [ minX, minY, minZ ] = meta.means.mins;
		const [ maxX, maxY, maxZ ] = meta.means.maxs;
		const rangeX = maxX - minX;
		const rangeY = maxY - minY;
		const rangeZ = maxZ - minZ;

		const scaleCodebook = meta.scales.codebook;
		const sh0Codebook   = meta.sh0.codebook;

		const inverseLog = ( v ) => Math.sign( v ) * ( Math.exp( Math.abs( v ) ) - 1.0 );

		for ( let i = 0; i < count; i ++ ) {

			const i3 = i * 3;
			const i4 = i * 4;

			// Unpack 16-bit split positions & apply inverse log transform

			const qx16 = ( meansU[ i4 + 0 ] << 8 ) | meansL[ i4 + 0 ];
			const qy16 = ( meansU[ i4 + 1 ] << 8 ) | meansL[ i4 + 1 ];
			const qz16 = ( meansU[ i4 + 2 ] << 8 ) | meansL[ i4 + 2 ];

			const lx = minX + ( qx16 / 65535.0 ) * rangeX;
			const ly = minY + ( qy16 / 65535.0 ) * rangeY;
			const lz = minZ + ( qz16 / 65535.0 ) * rangeZ;

			centers[ i3 + 0 ] = inverseLog( lx );
			centers[ i3 + 1 ] = inverseLog( ly );
			centers[ i3 + 2 ] = inverseLog( lz );

			// Unpack log-scales via codebook and convert to linear scale

			scales[ i3 + 0 ] = Math.exp( scaleCodebook[ scalesData[ i4 + 0 ] ] );
			scales[ i3 + 1 ] = Math.exp( scaleCodebook[ scalesData[ i4 + 1 ] ] );
			scales[ i3 + 2 ] = Math.exp( scaleCodebook[ scalesData[ i4 + 2 ] ] );

			// Unpack DC color (sh0) and opacity

			const dcR = sh0Codebook[ sh0Data[ i4 + 0 ] ];
			const dcG = sh0Codebook[ sh0Data[ i4 + 1 ] ];
			const dcB = sh0Codebook[ sh0Data[ i4 + 2 ] ];
			const alphaByte = sh0Data[ i4 + 3 ];

			colors[ i4 + 0 ] = Math.max( 0, Math.min( 255, Math.round( ( 0.5 + SH_C0 * dcR ) * 255.0 ) ) );
			colors[ i4 + 1 ] = Math.max( 0, Math.min( 255, Math.round( ( 0.5 + SH_C0 * dcG ) * 255.0 ) ) );
			colors[ i4 + 2 ] = Math.max( 0, Math.min( 255, Math.round( ( 0.5 + SH_C0 * dcB ) * 255.0 ) ) );
			colors[ i4 + 3 ] = alphaByte;

			// Unpack quaternion rotation

			let qx, qy, qz, qw;

			if ( version >= 3 ) {

				if ( quatsData ) {

					[ qx, qy, qz, qw ] = unpackSOGQuaternionV3(
						quatsData[ i4 + 0 ],
						quatsData[ i4 + 1 ],
						quatsData[ i4 + 2 ]
					);

				} else {

					// Early v3 draft stored exponential map in alpha channels of means_l, means_u, scales
					[ qx, qy, qz, qw ] = unpackSOGQuaternionV3(
						meansL[ i4 + 3 ],
						meansU[ i4 + 3 ],
						scalesData[ i4 + 3 ]
					);

				}

			} else {

				[ qx, qy, qz, qw ] = unpackSOGQuaternionV2( quatsData, i4 );

			}

			rotations[ i4 + 0 ] = qx;
			rotations[ i4 + 1 ] = qy;
			rotations[ i4 + 2 ] = qz;
			rotations[ i4 + 3 ] = qw;

		}

		// 3. Decode optional higher-order Spherical Harmonics (shN)

		let sh1 = null;
		let sh2 = null;
		let sh3 = null;

		if ( meta.shN && meta.shN.count > 0 ) {

			const [ centroidsFile, labelsFile ] = meta.shN.files;

			const [ centroidsBytes, labelsBytes ] = await Promise.all( [
				resolveTextureBytes( centroidsFile ),
				resolveTextureBytes( labelsFile )
			] );

			const [ centroidsData, labelsData ] = await Promise.all( [
				decodeWebPToRGBA( centroidsBytes ),
				decodeWebPToRGBA( labelsBytes )
			] );

			const shCodebook = meta.shN.codebook;
			const bands = meta.shN.bands; // 1, 2, or 3
			const coeffsPerChannel = bands === 1 ? 3 : ( bands === 2 ? 8 : 15 );

			if ( bands >= 1 ) sh1 = new Uint32Array( count * 3 );
			if ( bands >= 2 ) sh2 = new Uint32Array( count * 4 );
			if ( bands >= 3 ) sh3 = new Uint32Array( count * 6 );

			// Centroids texture is 64 * coeffsPerChannel pixels wide

			const centroidStride = 64 * coeffsPerChannel;

			for ( let i = 0; i < count; i ++ ) {

				const i4 = i * 4;
				const label = labelsData[ i4 + 0 ] | ( labelsData[ i4 + 1 ] << 8 );
				const cx = ( label % 64 ) * coeffsPerChannel;
				const cy = Math.floor( label / 64 );
				const basePixel = cy * centroidStride + cx;

				// Band 1 (3 coefficients per channel -> 3 Uint32s per splat)

				if ( sh1 ) {

					for ( let k = 0; k < 3; k ++ ) {

						const p = ( basePixel + k ) * 4;

						sh1[ i * 3 + k ] = packSH24(
							shCodebook[ centroidsData[ p + 0 ] ],
							shCodebook[ centroidsData[ p + 1 ] ],
							shCodebook[ centroidsData[ p + 2 ] ]
						);

					}

				}

				// Band 2 (5 coefficients per channel -> stored in stride 4)

				if ( sh2 ) {

					for ( let k = 0; k < 4; k ++ ) {

						const p = ( basePixel + 3 + k ) * 4;

						sh2[ i * 4 + k ] = packSH24(
							shCodebook[ centroidsData[ p + 0 ] ],
							shCodebook[ centroidsData[ p + 1 ] ],
							shCodebook[ centroidsData[ p + 2 ] ]
						);

					}

				}

				// Band 3 (7 coefficients per channel -> stored in stride 6)

				if ( sh3 ) {

					for ( let k = 0; k < 6; k ++ ) {

						const p = ( basePixel + 8 + k ) * 4;

						sh3[ i * 6 + k ] = packSH24(
							shCodebook[ centroidsData[ p + 0 ] ],
							shCodebook[ centroidsData[ p + 1 ] ],
							shCodebook[ centroidsData[ p + 2 ] ]
						);

					}

				}

			}

		}

		// WebGL2 Redirect: Return a pure data payload directly to splatTranscoder for gsplat/pmndrs loader use

		return {
			count: count,
			positions: centers,
			scales: scales,
			rotations: rotations,
			colors: colors,
			sphericalHarmonics: {
				sh1: sh1,
				sh2: sh2,
				sh3: sh3
			}
		};

	}

}

export { SOGLoader };
