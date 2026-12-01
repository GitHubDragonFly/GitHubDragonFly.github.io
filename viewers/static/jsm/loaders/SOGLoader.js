import {
	FileLoader,
	Loader,
	LoaderUtils
} from 'three';

import {
	createGaussianSplatGeometry,
	createPackedSphericalHarmonicsBand,
	writeColorBytesFromSH0,
	writeCovariance
} from '../utils/GaussianSplatUtils.js';

import { unzipSync } from '../libs/fflate.module.js';

const INV_SQRT2 = 0.7071067811865475;
const HALF_PI = Math.PI * 0.5;

/**
 * Decodes a WebP byte array into raw RGBA pixel bytes.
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
 * Quantizes a floating-point spherical harmonics coefficient into an unsigned byte (0-255).
 *
 * @private
 * @param {Uint8Array} target - Destination byte array.
 * @param {number} offset - Destination byte offset.
 * @param {number} value - Floating-point SH coefficient.
 */
function writeSHByte( target, offset, value ) {

	target[ offset ] = Math.max( 0, Math.min( 255, Math.round( value * 128.0 + 128.0 ) ) );

}

/**
 * Checks whether an ArrayBuffer starts with the JSON `{` character (ignoring leading whitespace).
 *
 * @private
 * @param {ArrayBuffer} buffer - The buffer to inspect.
 * @return {boolean} True if the buffer appears to be a JSON object.
 */
function isJSONBuffer( buffer ) {

	const bytes = new Uint8Array( buffer );

	for ( let i = 0; i < Math.min( bytes.length, 64 ); i ++ ) {

		const c = bytes[ i ];

		if ( c === 0x20 || c === 0x09 || c === 0x0A || c === 0x0D ) continue;

		return c === 0x7B;

	}

	return false;

}

/**
 * A loader for PlayCanvas Spatially Ordered Gaussians (`.sog`) files.
 * Supports both bundled `.sog` ZIP archives and unbundled `meta.json` manifests (v2 and v3).
 *
 * ```js
 * const loader = new SOGLoader();
 * const geometry = await loader.loadAsync( 'models/splat/example.sog' );
 * ```
 *
 * @augments Loader
 * @three_import import { SOGLoader } from 'three/addons/loaders/SOGLoader.js';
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
	 * Starts loading from the given URL and passes the loaded Gaussian Splat
	 * geometry to the `onLoad()` callback.
	 *
	 * @param {string} url - The path/URL of the `.sog` or `meta.json` file to be loaded.
	 * @param {function(BufferGeometry)} onLoad - Executed when the loading process has been finished.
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
	 * @return {Promise<BufferGeometry>} A promise that resolves to the parsed Gaussian Splat `BufferGeometry`.
	 */
	async parse( buffer, resourcePath = '' ) {

		let meta;
		let resolveTextureBytes;

		if ( isJSONBuffer( buffer ) ) {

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

			const files = unzipSync( new Uint8Array( buffer ) );

			if ( ! files[ 'meta.json' ] ) {

				throw new Error( 'THREE.SOGLoader: Missing meta.json in .sog archive.' );

			}

			meta = JSON.parse( new TextDecoder().decode( files[ 'meta.json' ] ) );
			resolveTextureBytes = async ( filename ) => files[ filename ];

		}

		const version = meta.version || 2;
		const count = meta.count;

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
			quatsBytes ? decodeWebPToRGBA( quatsBytes ) : Promise.resolve( null ),
			decodeWebPToRGBA( scalesBytes ),
			decodeWebPToRGBA( sh0Bytes )
		] );

		const centers = new Float32Array( count * 3 );
		const covariances = new Float32Array( count * 6 );
		const colors = new Uint8ClampedArray( count * 4 );

		const [ minX, minY, minZ ] = meta.means.mins;
		const [ maxX, maxY, maxZ ] = meta.means.maxs;
		const rangeX = maxX - minX;
		const rangeY = maxY - minY;
		const rangeZ = maxZ - minZ;

		const scaleCodebook = meta.scales.codebook;
		const sh0Codebook = meta.sh0.codebook;

		const inverseLog = ( v ) => Math.sign( v ) * ( Math.exp( Math.abs( v ) ) - 1.0 );

		for ( let i = 0; i < count; i ++ ) {

			const i3 = i * 3;
			const i4 = i * 4;
			const i6 = i * 6;

			// 1. Positions

			const qx16 = ( meansU[ i4 + 0 ] << 8 ) | meansL[ i4 + 0 ];
			const qy16 = ( meansU[ i4 + 1 ] << 8 ) | meansL[ i4 + 1 ];
			const qz16 = ( meansU[ i4 + 2 ] << 8 ) | meansL[ i4 + 2 ];

			const lx = minX + ( qx16 / 65535.0 ) * rangeX;
			const ly = minY + ( qy16 / 65535.0 ) * rangeY;
			const lz = minZ + ( qz16 / 65535.0 ) * rangeZ;

			centers[ i3 + 0 ] = inverseLog( lx );
			centers[ i3 + 1 ] = inverseLog( ly );
			centers[ i3 + 2 ] = inverseLog( lz );

			// 2. Scales & Rotations -> Covariance

			const sx = Math.exp( scaleCodebook[ scalesData[ i4 + 0 ] ] );
			const sy = Math.exp( scaleCodebook[ scalesData[ i4 + 1 ] ] );
			const sz = Math.exp( scaleCodebook[ scalesData[ i4 + 2 ] ] );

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

			writeCovariance( covariances, i6, sx, sy, sz, qx, qy, qz, qw );

			// 3. Colors (DC SH0 + opacity)

			const dcR = sh0Codebook[ sh0Data[ i4 + 0 ] ];
			const dcG = sh0Codebook[ sh0Data[ i4 + 1 ] ];
			const dcB = sh0Codebook[ sh0Data[ i4 + 2 ] ];

			const alphaByte = sh0Data[ i4 + 3 ];

			const alpha = version >= 3
				? Math.min( 1.0, Math.pow( alphaByte / 204.0, 2 ) )
				: alphaByte / 255.0;

			writeColorBytesFromSH0( colors, i4, dcR, dcG, dcB, alpha );

		}

		// 4. Optional higher-order Spherical Harmonics

		const sphericalHarmonics = {};

		if ( meta.shN && meta.shN.count > 0 ) {

			const bands = meta.shN.bands;
			const coeffsPerChannel = bands === 1 ? 3 : ( bands === 2 ? 8 : 15 );
			const [ centroidsFile, labelsFile ] = meta.shN.files;

			const [ centroidsBytes, labelsBytes ] = await Promise.all( [
				resolveTextureBytes( centroidsFile ),
				resolveTextureBytes( labelsFile )
			] );

			const [ centroidsData, labelsData ] = await Promise.all( [
				decodeWebPToRGBA( centroidsBytes ),
				decodeWebPToRGBA( labelsBytes )
			] );

			const sh1Band = bands >= 1 ? createPackedSphericalHarmonicsBand( count, 1 ) : null;
			const sh2Band = bands >= 2 ? createPackedSphericalHarmonicsBand( count, 2 ) : null;
			const sh3Band = bands >= 3 ? createPackedSphericalHarmonicsBand( count, 3 ) : null;

			const shCodebook = meta.shN.codebook;
			const centroidStride = 64 * coeffsPerChannel;

			for ( let i = 0; i < count; i ++ ) {

				const i4 = i * 4;
				const label = labelsData[ i4 + 0 ] | ( labelsData[ i4 + 1 ] << 8 ) | ( labelsData[ i4 + 2 ] << 16 );

				const cx = ( label % 64 ) * coeffsPerChannel;
				const cy = Math.floor( label / 64 );
				const basePixel = cy * centroidStride + cx;

				if ( sh1Band ) {

					const dst = i * 12;
					for ( let k = 0; k < 3; k ++ ) {

						const p = ( basePixel + k ) * 4;
						writeSHByte( sh1Band.bytes, dst + k * 3 + 0, shCodebook[ centroidsData[ p + 0 ] ] );
						writeSHByte( sh1Band.bytes, dst + k * 3 + 1, shCodebook[ centroidsData[ p + 1 ] ] );
						writeSHByte( sh1Band.bytes, dst + k * 3 + 2, shCodebook[ centroidsData[ p + 2 ] ] );

					}

				}

				if ( sh2Band ) {

					const dst = i * 16;

					for ( let k = 0; k < 5; k ++ ) {

						const p = ( basePixel + 3 + k ) * 4;

						writeSHByte( sh2Band.bytes, dst + k * 3 + 0, shCodebook[ centroidsData[ p + 0 ] ] );
						writeSHByte( sh2Band.bytes, dst + k * 3 + 1, shCodebook[ centroidsData[ p + 1 ] ] );
						writeSHByte( sh2Band.bytes, dst + k * 3 + 2, shCodebook[ centroidsData[ p + 2 ] ] );

					}

				}

				if ( sh3Band ) {

					const dst = i * 24;

					for ( let k = 0; k < 7; k ++ ) {

						const p = ( basePixel + 8 + k ) * 4;

						writeSHByte( sh3Band.bytes, dst + k * 3 + 0, shCodebook[ centroidsData[ p + 0 ] ] );
						writeSHByte( sh3Band.bytes, dst + k * 3 + 1, shCodebook[ centroidsData[ p + 1 ] ] );
						writeSHByte( sh3Band.bytes, dst + k * 3 + 2, shCodebook[ centroidsData[ p + 2 ] ] );

					}

				}

			}

			if ( sh1Band ) sphericalHarmonics.sh1 = sh1Band.packed;
			if ( sh2Band ) sphericalHarmonics.sh2 = sh2Band.packed;
			if ( sh3Band ) sphericalHarmonics.sh3 = sh3Band.packed;

		}

		return createGaussianSplatGeometry( centers, covariances, colors, sphericalHarmonics );

	}

}

export { SOGLoader };
