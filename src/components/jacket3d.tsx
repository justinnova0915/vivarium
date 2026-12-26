import * as THREE from "three";

export const NO_RAYCAST = () => null;

export type FaceSpec =
  | string
  | { color?: string; map?: THREE.Texture; roughness?: number };

export function BoxMaterials({
  faces,
  roughness = 0.88,
}: {
  faces: [FaceSpec, FaceSpec, FaceSpec, FaceSpec, FaceSpec, FaceSpec];
  roughness?: number;
}) {
  return (
    <>
      {faces.map((f, i) =>
        typeof f === "string" ? (
          <meshStandardMaterial key={i} attach={`material-${i}`} color={f} roughness={roughness} />
        ) : (
          <meshStandardMaterial
            key={i}
            attach={`material-${i}`}
            color={f.color}
            map={f.map}
            roughness={f.roughness ?? roughness}
          />
        )
      )}
    </>
  );
}

export function CrateSleeveMesh(p: {
  w: number;
  h: number;
  cardT: number;
  cavity: number;
  wallW: number;
  discR: number;
  discT: number;
  discBaseX: number;
  edgeColor: string;
  backColor: string;
  innerColor: string;
  coverTex: THREE.Texture;
  grooveTex: THREE.Texture;
  isDiscHidden: boolean;
  onDiscRef: (el: THREE.Mesh | null) => void;
}) {
  const { w, h, cardT, cavity, wallW, discR, discT, discBaseX, edgeColor, backColor, innerColor, coverTex, grooveTex, isDiscHidden, onDiscRef } = p;
  const cardZ = (cavity + cardT) / 2;

  return (
    <>
      <mesh ref={onDiscRef} visible={!isDiscHidden} position={[discBaseX, 0, 0]} rotation={[Math.PI / 2, 0, 0]} castShadow receiveShadow>
        <cylinderGeometry args={[discR, discR, discT, 64]} />
        <meshStandardMaterial map={grooveTex} roughness={0.45} />
      </mesh>
      <mesh position={[0, 0, cardZ]} castShadow receiveShadow>
        <boxGeometry args={[w, h, cardT]} />
        <BoxMaterials
          roughness={0.9}
          faces={[edgeColor, edgeColor, edgeColor, edgeColor, { map: coverTex, roughness: 0.82 }, { color: innerColor, roughness: 0.95 }]}
        />
      </mesh>
      <mesh position={[0, 0, -cardZ]} castShadow receiveShadow>
        <boxGeometry args={[w, h, cardT]} />
        <BoxMaterials
          roughness={0.9}
          faces={[edgeColor, edgeColor, edgeColor, edgeColor, { color: innerColor, roughness: 0.95 }, { color: backColor, roughness: 0.88 }]}
        />
      </mesh>
      <mesh position={[0, h / 2 - wallW / 2, 0]} raycast={NO_RAYCAST}>
        <boxGeometry args={[w, wallW, cavity]} />
        <BoxMaterials
          roughness={0.9}
          faces={[{ color: innerColor, roughness: 0.95 }, edgeColor, edgeColor, { color: innerColor, roughness: 0.95 }, edgeColor, edgeColor]}
        />
      </mesh>
      <mesh position={[0, -h / 2 + wallW / 2, 0]} raycast={NO_RAYCAST}>
        <boxGeometry args={[w, wallW, cavity]} />
        <BoxMaterials
          roughness={0.9}
          faces={[{ color: innerColor, roughness: 0.95 }, edgeColor, { color: innerColor, roughness: 0.95 }, edgeColor, edgeColor, edgeColor]}
        />
      </mesh>
      <mesh position={[-w / 2 + wallW / 2, 0, 0]} raycast={NO_RAYCAST}>
        <boxGeometry args={[wallW, h - wallW * 2, cavity]} />
        <meshStandardMaterial color={edgeColor} roughness={0.9} />
      </mesh>
    </>
  );
}
